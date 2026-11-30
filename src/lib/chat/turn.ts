import { createHash } from "node:crypto";
import { getCompatibilityMode, getMaxFailoverAttempts } from "../../config/index.js";
import {
  getMaxOutputTokens,
  getModelEnum,
  getThinkingConfig,
  type ReasoningEffort,
} from "../../config/models.js";
import { t } from "../../i18n/index.js";
import type { AccountService } from "../accounts/service.js";
import {
  buildEnvelope,
  newRequestIdentity,
  type ConversationIdentity,
  type GeminiContent,
} from "../antigravity/envelope.js";
import { ConversationRegistry } from "./identity.js";
import { applyCompatibility, RULES } from "./compatibility.js";
import { isDefinitive, ClientDisconnectedError, UpstreamError } from "../antigravity/errors.js";
import { failureScope, refusalKey } from "../antigravity/scope.js";
import { readSse, streamGenerate } from "../antigravity/rpc.js";
import { noopLogger, type Logger } from "../logger.js";
import { formatCitationsFooter, type GroundingMetadata } from "./grounding.js";
import { normalizeToolCalls } from "./tools.js";
import { rememberSignature } from "./signatures.js";
import type { Warning } from "./diagnostics.js";

export interface TurnUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: {
    cached_tokens: number;
  };
  completion_tokens_details?: {
    reasoning_tokens: number;
  };
}

export interface TurnResult {
  content: string;
  finishReason: string;
  usage: TurnUsage | null;
  toolCalls: Array<{ id: string; name: string; arguments: string; thoughtSignature?: string }>;
  blockedReason?: string;
  warnings?: Warning[];
  groundingMetadata?: GroundingMetadata;
  reasoningContent?: string;
}

export interface TurnInput {
  runtimeModel: string;
  contents: GeminiContent[];
  systemInstruction: string;
  effort: ReasoningEffort;
  tools?: { functionDeclarations: unknown[] };
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  stopSequences?: string[];
  responseMimeType?: string;
  responseSchema?: unknown;
  enableWebSearch?: boolean;
}

export interface TurnOutcome {
  result: TurnResult;
  accountId: string;
}

export class AllAccountsFailedError extends Error {
  override name = "AllAccountsFailedError";
  constructor(
    readonly failures: Array<{
      accountId: string;
      kind: string;
      message: string;
      retryAfterMs?: number | null;
      /** The appeal form a TOS block names, when the backend provides one. */
      appealUrl?: string | null;
    }>,
  ) {
    super(
      failures.length === 0
        ? t("account.noEligible")
        : t("account.allFailed", {
            failures: failures.map((f) => `${f.accountId}(${f.kind})`).join(", "),
          }),
    );
    Object.setPrototypeOf(this, AllAccountsFailedError.prototype);
  }
}

export interface TurnDeps {
  accounts: AccountService;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  logger?: Logger;
  /**
   * Conversation identity + account affinity. The server passes one shared registry so a
   * conversation keeps its cascade and its account across requests; a TurnRunner built
   * without one gets its own (tests, one-off callers).
   */
  identities?: ConversationRegistry;
}

/**
 * Errors left over AFTER the first streamed content: failover is over (spec
 * §6.3), so they are not an account failure and `run` propagates them to the
 * caller instead of trying the next account.
 */
const fatalAfterContent = new WeakSet<object>();

/**
 * Maps the backend `finishReason` to the OpenAI vocabulary.
 * Unknown upstream reasons map to "stop" with a diagnostic warning.
 * `SAFETY`/`RECITATION` are content blocks: reporting them as `content_filter`.
 */
export function mapFinishReason(raw: string | undefined): { reason: string; warning?: Warning } {
  if (raw === "STOP") return { reason: "stop" };
  if (raw === "MAX_TOKENS") return { reason: "length" };
  if (raw === "SAFETY" || raw === "RECITATION") return { reason: "content_filter" };
  return {
    reason: "stop",
    warning: {
      field: "finish_reason",
      reason: t("warn.unknownFinishReason", { reason: raw ?? "undefined" }),
    },
  };
}

/**
 * The upstream refused this exact request on more than one account, with the same verdict.
 *
 * A verdict that does not change when the account changes is not about the account: it is
 * about the request (or about a limit shared above the pool). Retrying the same payload —
 * on this account, on the next one, or in the next request — fails identically, so the
 * runner stops spending accounts on it. Measured 2026-11-15: a system instruction
 * containing one literal string answered `429 RESOURCE_EXHAUSTED` on every account, which
 * the pool turned into six upstream calls and a "pool out of quota" the client then retried.
 */
export class RequestRefusedError extends Error {
  override name = "RequestRefusedError";
  constructor(
    readonly model: string,
    readonly accounts: readonly string[],
    readonly upstream: UpstreamError,
    readonly fingerprint: string,
    /** Compatibility rules that had already been applied to this request. */
    readonly compatRules: readonly string[] = [],
  ) {
    super(t("chat.requestRefused", { accounts: accounts.length, detail: upstream.message }));
    Object.setPrototypeOf(this, RequestRefusedError.prototype);
  }
}

/**
 * Runs a turn against the pool. Failover exists only BEFORE the first byte:
 * once the text starts flowing there is no way to switch accounts, and the
 * failure becomes a visible error (spec §6.3).
 */
/**
 * The parts of a request that decide what the upstream answers. Two turns with the same
 * fingerprint are the same request, so a refusal that survives an account change is about
 * the payload — not about the pool.
 */
function requestFingerprint(input: TurnInput): string {
  return createHash("sha256")
    .update(input.runtimeModel)
    .update("\u0000")
    .update(input.systemInstruction)
    .update("\u0000")
    .update(JSON.stringify(input.contents))
    .update("\u0000")
    .update(JSON.stringify(input.tools ?? null))
    .update("\u0000")
    .update(input.effort)
    .digest("hex")
    .slice(0, 16);
}

/** The account that served the previous turn goes first; the rest keeps its order. */
function pinFirst<T extends { id: string }>(candidates: readonly T[], pinned: string | null): readonly T[] {
  if (pinned === null) return candidates;
  const index = candidates.findIndex((candidate) => candidate.id === pinned);
  if (index <= 0) return candidates;
  const ordered = [...candidates];
  const [chosen] = ordered.splice(index, 1);
  if (chosen) ordered.unshift(chosen);
  return ordered;
}

export class TurnRunner {
  private readonly logger: Logger;
  private readonly identities: ConversationRegistry;

  constructor(private readonly deps: TurnDeps) {
    this.logger = deps.logger ?? noopLogger;
    this.identities = deps.identities ?? new ConversationRegistry();
  }

  async run(
    input: TurnInput,
    opts: { signal?: AbortSignal; onDelta?: (text: string) => void; onReasoningDelta?: (text: string) => void } = {},
  ): Promise<TurnOutcome> {
    // The conversation keeps its cascade id and its account: switching accounts inside one
    // conversation is the one routing shape a human cannot produce.
    const key = this.identities.key(input.contents, input.systemInstruction);
    const conversation = this.identities.state(key);
    // A chave da conversa é calculada sobre o input original; a compatibilidade age no que
    // vai para o upstream, e o fingerprint descreve exatamente isso.
    const compatibility = applyCompatibility(input, getCompatibilityMode(this.deps.env));
    const wire = compatibility.input;
    const appliedRules = compatibility.hits.filter((hit) => hit.applied).map((hit) => hit.ruleId);
    if (compatibility.hits.length > 0) {
      this.logger.warn(
        { runtimeModel: input.runtimeModel, hits: compatibility.hits, mode: getCompatibilityMode(this.deps.env) },
        appliedRules.length > 0 ? "compatibility rule applied" : "compatibility rule matched",
      );
    }
    const ordered = await this.deps.accounts.orderFor(wire.runtimeModel);
    const candidates = pinFirst(ordered, conversation.accountId);
    const limit = getMaxFailoverAttempts(this.deps.env);
    const failures: Array<{
      accountId: string;
      kind: string;
      message: string;
      retryAfterMs?: number | null;
      appealUrl?: string | null;
    }> = [];
    this.logger.debug(
      {
        runtimeModel: input.runtimeModel,
        cascadeId: conversation.cascadeId,
        step: conversation.step,
        candidates: candidates.map((c) => c.id),
        limit,
      },
      "turn candidates",
    );
    // The first definitive error seen across the pool. A 404 is authoritative for an
    // endpoint but not for an account (see the catch below), so it is remembered and only
    // rethrown once every account has failed with the same kind.
    let definitiveError: UpstreamError | null = null;
    const tried = new Set<string>();
    // The same refusal, verbatim, from two accounts means the verdict is about the request.
    const verdicts = new Map<string, string>();
    const fingerprint = requestFingerprint(wire);

    for (const candidate of candidates.slice(0, limit)) {
      if (tried.has(candidate.id)) continue;
      tried.add(candidate.id);

      // A client that already left cannot be served: the account switch would spend a
      // full upstream turn on a dead request.
      if (opts.signal?.aborted) throw new ClientDisconnectedError();
      const releaseInFlight = this.deps.accounts.acquireInFlight?.(candidate.id);
      try {
        this.logger.debug({ accountId: candidate.id }, "account attempt");
        const fresh = await this.deps.accounts.ensureFresh(candidate);
        if (!fresh.projectId) {
          throw new UpstreamError("server_error", 0, t("chat.accountWithoutProjectId"));
        }
        this.deps.accounts.markUsed(candidate.id);
        const result = await this.runOnce(
          wire,
          fresh.accessToken ?? "",
          fresh.projectId,
          opts,
          conversation,
        );
        if (compatibility.hits.some((hit) => hit.applied)) {
          result.warnings = [
            ...(result.warnings ?? []),
            ...compatibility.hits
              .filter((hit) => hit.applied)
              .map((hit) => {
                const rule = RULES.find((candidate) => candidate.id === hit.ruleId);
                return rule?.action.kind === "mask-literal"
                  ? { field: "content", reason: t("warn.contentMasked") }
                  : { field: "system_instruction", reason: t("warn.systemInstructionRelocated") };
              }),
          ];
        }
        this.identities.recordSuccess(key, candidate.id);
        // The turn is the evidence that the wait is over for this family.
        this.deps.accounts.clearCooldown(candidate.id, wire.runtimeModel);
        return { result, accountId: candidate.id };
      } catch (error) {
          if (!(error instanceof UpstreamError)) throw error;

          // After the first content the answer is on the wire, so switching accounts is
          // over: that failure propagates as itself (spec §6.3).
          if (fatalAfterContent.has(error)) throw error;

          // Account vs endpoint asymmetry. For ENDPOINTS a 404 is authoritative -- a single
          // backend, the primary channel is the authority, and `rpc.ts` already stops on it.
          // For ACCOUNTS it is not: each account has its own catalog, so a model this one
          // lacks may be present on the next. A definitive failure therefore fails over like
          // any other account failure -- recorded, but with no state change -- and is
          // rethrown below only once every account agrees (spec D10, §6.2).
          if (isDefinitive(error.kind)) {
            definitiveError ??= error;
            // Only model/license refusals reflect per-account entitlement; payload rejections
            // (`client_error`) must never exclude the account from future requests.
            if (error.kind === "model_not_found" || error.kind === "license") {
              this.deps.accounts.denyModel?.(candidate.id, wire.runtimeModel);
            }
            this.logger.warn(
              { accountId: candidate.id, kind: error.kind, status: error.status, definitive: true },
              "account failure",
            );
            failures.push({ accountId: candidate.id, kind: error.kind, message: error.message });
            continue;
          }

          // A throttle the backend does not attribute (no reset hint) is not evidence about
          // this account, so it changes no state: the account is not parked, and the next
          // account gets a try. If that next account answers with the same refusal, the
          // verdict is about the request, and another account would only repeat it.
          //
          // An attributed throttle never reaches here: the backend named this account's own
          // wait, so it follows the normal account-failure path below (bench + failover)
          // instead of stopping the pool on a verdict the request did not produce.
          if (error.kind === "transient_rate_limit" && failureScope(error) === "request") {
            const verdict = refusalKey(error);
            const previous = verdicts.get(verdict);
            if (previous !== undefined && previous !== candidate.id) {
              this.logger.warn(
                {
                  runtimeModel: input.runtimeModel,
                  fingerprint,
                  accounts: [previous, candidate.id],
                  kind: error.kind,
                  status: error.status,
                  ...(appliedRules.length > 0 ? { compatRules: appliedRules } : {}),
                },
                "request refused by upstream",
              );
              throw new RequestRefusedError(
                input.runtimeModel,
                [previous, candidate.id],
                error,
                fingerprint,
                appliedRules,
              );
            }
            verdicts.set(verdict, candidate.id);
            this.logger.warn(
              { accountId: candidate.id, kind: error.kind, status: error.status, action: "none" },
              "account failure",
            );
            failures.push({
              accountId: candidate.id,
              kind: error.kind,
              message: error.message,
              retryAfterMs: error.retryAfterMs,
            });
            continue;
          }

          if (failureScope(error) === "account") {
            this.deps.accounts.applyFailure(candidate.id, error, wire.runtimeModel);
          }
          this.logger.warn(
            {
              accountId: candidate.id,
              kind: error.kind,
              status: error.status,
              // client_error, model_not_found, server_error and license change no state,
              // so name the action instead of the (misleadingly empty) cooldown window.
              action:
                error.kind === "quota" || error.kind === "transient_rate_limit"
                  ? "cooldown"
                  : error.kind === "auth" ||
                      error.kind === "validation_required" ||
                      error.kind === "account_blocked"
                    ? "invalid"
                    : "none",
            },
            "account failure",
          );
          // After a 429 that account's snapshot is stale: refresh the quota
          // best-effort (spec §9.3). Without blocking failover.
          if (error.status === 429) {
            void this.deps.accounts.refreshQuota(candidate.id).catch(() => undefined);
          }
          failures.push({
            accountId: candidate.id,
            kind: error.kind,
            message: error.message,
            retryAfterMs: error.retryAfterMs,
            appealUrl: error.appealUrl,
          });
        } finally {
          releaseInFlight?.();
        }
      }

    // A pool failure is only right when the accounts disagree. When every account rejected
    // the request with the same definitive error -- a model absent from all of them -- that
    // error is the answer: one clean 404 naming the model, not a pool failure that hides it
    // (spec D10).
    const definitive = definitiveError;
    if (definitive && failures.every((failure) => failure.kind === definitive.kind)) {
      this.logger.warn(
        { runtimeModel: input.runtimeModel, kind: definitive.kind, status: definitive.status },
        "turn rejected",
      );
      throw definitive;
    }

    this.logger.warn(
      {
        runtimeModel: input.runtimeModel,
        failures: failures.map((f) => ({ accountId: f.accountId, kind: f.kind })),
      },
      "all accounts failed",
    );
    throw new AllAccountsFailedError(failures);
  }

  private async runOnce(
    input: TurnInput,
    accessToken: string,
    projectId: string,
    opts: { signal?: AbortSignal; onDelta?: (text: string) => void; onReasoningDelta?: (text: string) => void },
    conversation: ConversationIdentity,
  ): Promise<TurnResult> {
    const identity = newRequestIdentity(input.runtimeModel, conversation, getModelEnum(input.runtimeModel));
    const maxOutputTokens = getMaxOutputTokens(input.runtimeModel);
    const envelope = buildEnvelope({
      projectId,
      runtimeModel: input.runtimeModel,
      contents: input.contents,
      systemInstruction: input.systemInstruction,
      thinking: getThinkingConfig(input.runtimeModel, input.effort),
      maxOutputTokens: Math.min(input.maxTokens ?? maxOutputTokens, maxOutputTokens),
      tools: input.tools ? [input.tools] : undefined,
      sessionId: identity.sessionId,
      labels: identity.labels,
      requestId: identity.requestId,
      temperature: input.temperature,
      topP: input.topP,
      topK: input.topK,
      stopSequences: input.stopSequences,
      responseMimeType: input.responseMimeType,
      responseSchema: input.responseSchema,
      enableWebSearch: input.enableWebSearch,
    });

    const response = await streamGenerate(accessToken, envelope, {
      signal: opts.signal,
      env: this.deps.env,
      fetchImpl: this.deps.fetchImpl,
      logger: this.logger,
    });

    let content = "";
    let reasoningContent = "";
    let rawFinishReason: string | undefined;
    let blockedReason: string | undefined;
    let usage: TurnResult["usage"] = null;
    let sawFinish = false;
    let latestGrounding: GroundingMetadata | undefined;
    const warnings: Warning[] = [];
    const toolParts: Array<Record<string, unknown>> = [];

    try {
      for await (const chunk of readSse(response, { signal: opts.signal, env: this.deps.env, logger: this.logger })) {
        const candidate = chunk.response?.candidates?.[0];
        const chunkBlocked =
          candidate?.promptFeedback?.blockReason ?? chunk.response?.promptFeedback?.blockReason;
        if (chunkBlocked && !blockedReason) {
          blockedReason = chunkBlocked;
        }

        const chunkGrounding = (candidate?.groundingMetadata ??
          chunk.response?.groundingMetadata) as GroundingMetadata | undefined;
        if (chunkGrounding) {
          latestGrounding = chunkGrounding;
        }

        for (const part of candidate?.content?.parts ?? []) {
          const text = part.text;
          if (typeof text === "string" && text.length > 0) {
            if (part.thought === true) {
              reasoningContent += text;
              opts.onReasoningDelta?.(text);
            } else {
              content += text;
              opts.onDelta?.(text);
            }
          }
          if (part.functionCall) toolParts.push(part);
        }
        if (candidate?.finishReason) {
          sawFinish = true;
          rawFinishReason = candidate.finishReason;
        }
        const meta = chunk.response?.usageMetadata;
        if (meta) {
          const prompt = meta.promptTokenCount ?? 0;
          const cacheRead = meta.cachedContentTokenCount ?? 0;
          const thoughts = meta.thoughtsTokenCount ?? 0;
          usage = {
            prompt_tokens: prompt,
            completion_tokens: (meta.candidatesTokenCount ?? 0) + thoughts,
            total_tokens: meta.totalTokenCount ?? 0,
            prompt_tokens_details: {
              cached_tokens: cacheRead,
            },
            completion_tokens_details: {
              reasoning_tokens: thoughts,
            },
          };
        }
      }

      // A response the backend's filters blocked arrives as content followed by a
      // clean end of body with no finishReason (measured). Content plus a clean end
      // is therefore the answer, not a broken stream; only a stream that produced
      // nothing at all is a failure. The cost of the trade-off is that a body
      // truncated exactly at a chunk boundary reads as complete — which still hands
      // the caller the text that arrived, instead of a 503 that discards it.
      if (!blockedReason && !sawFinish && content.length === 0 && reasoningContent.length === 0 && toolParts.length === 0) {
        throw new UpstreamError("server_error", 0, t("chat.streamWithoutFinishReason"));
      }
    } catch (error) {
      // The client hung up: the caller's verdict is the answer, not a failure to wrap
      // or fail over (measured: the 2nd account was started on a dead request).
      if (error instanceof ClientDisconnectedError) throw error;
      // A dropped connection or a stall surfaces as a plain Error from the reader.
      // Classify it here so the runner can act on it: in `stream:false` nothing has
      // reached the client yet, so there is still an account to fail over to.
      const failure =
        error instanceof UpstreamError
          ? error
          : new UpstreamError(
              "server_error",
              0,
              error instanceof Error ? error.message : String(error),
            );
      // Fatal after the first content only when there is a stream consumer:
      // in `stream:false` nothing reached the client until the final JSON, so a
      // recoverable error mid-generation can still fall through to the next
      // account (spec §6.3).
      if ((opts.onDelta || opts.onReasoningDelta) && (content.length > 0 || reasoningContent.length > 0)) {
        fatalAfterContent.add(failure);
      }
      throw failure;
    }

    if (!blockedReason) {
      const citationsFooter = formatCitationsFooter(latestGrounding);
      if (citationsFooter) {
        content += citationsFooter;
        opts.onDelta?.(citationsFooter);
      }
    }

    if (blockedReason) {
      warnings.push({
        field: "promptFeedback",
        reason: t("warn.promptBlocked", { reason: blockedReason }),
      });
      return {
        content: "",
        finishReason: "content_filter",
        usage,
        toolCalls: [],
        blockedReason,
        warnings,
      };
    }

    // `normalizeToolCalls` returns the nested OpenAI shape (function.{name,arguments});
    // `TurnResult` expects the flattened shape `buildCompletion` consumes, preserving
    // the `thoughtSignature` for multi-turn continuity (spec §15).
    const toolCalls = normalizeToolCalls(toolParts).map((call) => ({
      id: call.id ?? "",
      name: call.function?.name ?? "",
      arguments: call.function?.arguments ?? "{}",
      ...(call.thoughtSignature ? { thoughtSignature: call.thoughtSignature } : {}),
    }));
    // Remember what the upstream signed before the client can drop it: the next turn's
    // history must carry these signatures again (see signatures.ts).
    for (const call of toolCalls) {
      if (call.id && call.thoughtSignature) rememberSignature(call.id, call.thoughtSignature);
    }

    let finishReason: string;
    if (rawFinishReason === "SAFETY" || rawFinishReason === "RECITATION") {
      finishReason = "content_filter";
    } else if (toolCalls.length > 0) {
      finishReason = "tool_calls";
    } else {
      const mapped = mapFinishReason(rawFinishReason);
      finishReason = mapped.reason;
      if (mapped.warning) {
        warnings.push(mapped.warning);
      }
    }

    return {
      content,
      finishReason,
      usage,
      toolCalls,
      ...(reasoningContent.length > 0 ? { reasoningContent } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(latestGrounding ? { groundingMetadata: latestGrounding } : {}),
    };
  }
}
