import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  InvalidEffortError,
  getPublicModels,
  normalizeEffort,
  resolveRuntimeModel,
  type ReasoningEffort,
} from "../config/models.js";
import { getStreamFlushPatienceMs, isGenerationConfigMapEnabled } from "../config/index.js";
import { t } from "../i18n/index.js";
import type { AccountStore } from "../lib/accounts/store.js";
import { AccountService } from "../lib/accounts/service.js";
import { ClientDisconnectedError, isDefinitive, isPoolRateLimited, UpstreamError } from "../lib/antigravity/errors.js";
import { AllAccountsFailedError, RequestRefusedError, TurnRunner } from "../lib/chat/turn.js";
import { getConversationRegistry } from "../lib/chat/identity.js";
import { toResetPhrase } from "../lib/format/datetime.js";
import { toContents, type ChatMessage } from "../lib/chat/compose.js";
import {
  buildFunctionDeclarations,
  extractToolDefs,
  hasWebSearchTool,
  toolInstruction,
} from "../lib/chat/tools.js";
import {
  DECLARED_IGNORED_FIELDS,
  WarningCollector,
  type Warning,
} from "../lib/chat/diagnostics.js";
import { buildResponseFormatConfig } from "../lib/chat/schema-sanitizer.js";
import { getAccountService, getStore } from "../lib/runtime.js";
import { extractStructuredGrounding } from "../lib/chat/grounding.js";
import {
  buildChunk,
  buildCompletion,
  sseEvent,
  SSE_DONE,
  toOpenAIErrorBody,
} from "../lib/openai-format/index.js";

interface StreamOptions {
  include_usage?: boolean;
  [key: string]: unknown;
}

interface ChatBody {
  model: string;
  messages: ChatMessage[];
  stream?: boolean;
  reasoning_effort?: unknown;
  max_tokens?: number;
  max_completion_tokens?: number;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  stop?: string | string[];
  response_format?: unknown;
  stream_options?: StreamOptions;
  tools?: unknown[];
  tool_choice?: unknown;
  web_search?: boolean;
  web_search_options?: Record<string, unknown>;
  [key: string]: unknown;
}

const bodySchema = {
  body: {
    type: "object",
    required: ["model", "messages"],
    properties: {
      model: { type: "string" },
      messages: { type: "array", minItems: 1, items: { type: "object", required: ["role"] } },
      stream: { type: "boolean" },
      reasoning_effort: {},
      max_tokens: { type: "integer" },
      max_completion_tokens: { type: "integer" },
      temperature: { type: "number" },
      top_p: { type: "number" },
      top_k: { type: "integer" },
      stop: {},
      response_format: {},
      stream_options: {},
      tools: { type: "array" },
      tool_choice: {},
      web_search: {},
      web_search_options: {},
    },
  },
} as const;

const KNOWN_BODY_FIELDS = new Set([
  "model",
  "messages",
  "stream",
  "reasoning_effort",
  "max_tokens",
  "max_completion_tokens",
  "temperature",
  "top_p",
  "top_k",
  "stop",
  "response_format",
  "stream_options",
  "tools",
  "tool_choice",
  "web_search",
  "web_search_options",
]);

/**
 * The upstream classifies a definitive failure by *why* it refused; the caller must see
 * the same distinction. A `model_not_found` is a 404 naming the model, but a
 * `client_error` (400 — a rejected request) or a `license` (403) is not a missing model
 * and must keep its own status and message: collapsing every definitive error onto 404
 * "not found" sent the caller to the catalog when the request was what the backend
 * refused (spec D12).
 *
 * A pool that failed only on rate limits is the one case that must NOT be a 503: a 503
 * `server_error` reads as "retry now". A retryable 429 did not help either — measured, the
 * client re-issued every ~0.5s while stuck in "thinking", so the loop never ended. It is
 * reported as a 400 the client treats as final, naming the model and saying to try another.
 */
function mapTurnError(
  error: unknown,
  model: string,
  fallback: number,
  poolDetail: string,
  allDenied = false,
): { status: number; body: { error: unknown } } {
  if (error instanceof UpstreamError && error.kind === "model_not_found") {
    return toOpenAIErrorBody(
      new Error(t("chat.modelRejected", { model, detail: error.message })),
      404,
    ) as { status: number; body: { error: unknown } };
  }
  if (error instanceof UpstreamError && isDefinitive(error.kind)) {
    // A definitive error carries its own status — but only when it is a real HTTP code:
    // the abort sites used to send 0, which Fastify rejects (FST_ERR_BAD_STATUS_CODE)
    // and turns into a 500 in the error handler.
    const status = error.status >= 400 && error.status <= 599 ? error.status : 502;
    return toOpenAIErrorBody(
      new Error(t("chat.modelRejected", { model, detail: error.message })),
      status,
    ) as { status: number; body: { error: unknown } };
  }
  if (error instanceof RequestRefusedError) {
    // The upstream answered the same way on more than one account: the payload is what it
    // refuses. Never a pool verdict, and never retryable — the same request fails again.
    return toOpenAIErrorBody(new Error(error.message), 400, {
      code: "upstream_refused_request",
    }) as { status: number; body: { error: unknown } };
  }
  if (
    error instanceof AllAccountsFailedError &&
    error.failures.length > 0 &&
    error.failures.every((failure) => failure.kind === "account_blocked")
  ) {
    // Every account is suspended upstream. That is neither the model's fault nor a
    // transient fault: name the appeal, keep the status final (403, not a 5xx the client
    // retries) and a code distinct from the generic `antigravity_error`.
    const appeal = error.failures.find((failure) => failure.appealUrl)?.appealUrl ?? null;
    return toOpenAIErrorBody(
      new Error(
        t(appeal === null ? "chat.poolAllBlockedNoAppeal" : "chat.poolAllBlocked", {
          accounts: error.failures.length,
          appeal: appeal ?? "",
        }),
      ),
      403,
      { code: "accounts_blocked" },
    ) as { status: number; body: { error: unknown } };
  }
  if (error instanceof AllAccountsFailedError && error.failures.length === 0 && allDenied) {
    return toOpenAIErrorBody(new Error(t("chat.modelNotFound", { model })), 404) as {
      status: number;
      body: { error: unknown };
    };
  }
  if (error instanceof AllAccountsFailedError && (isPoolRateLimited(error.failures) || error.failures.length === 0)) {
    // The pool is drained by quota, or empty (every account in cooldown). A retryable
    // status kept the client re-issuing — measured at ~0.5s — so the loop never ended. A
    // 400 it treats as final is what makes it stop. A pool that failed on a real transient
    // (all `server_error`) is NOT this case and keeps its 503.
    return toOpenAIErrorBody(new Error(poolDetail), 400) as { status: number; body: { error: unknown } };
  }
  return toOpenAIErrorBody(error, fallback) as { status: number; body: { error: unknown } };
}

/**
 * The message a drained or empty pool answers with, and that the request logs — the same
 * text in both places so the terminal explains the client's error without a second lookup.
 */
export function poolDetailMessage(model: string, soonestCooldownUntil: number | null): string {
  const reset = toResetPhrase(soonestCooldownUntil);
  return reset
    ? t("chat.poolEmpty", { model, reset })
    : t("chat.poolEmptyNoReset", { model });
}

/**
 * Aborts the upstream only on a real disconnect: `writableFinished` distinguishes
 * the normal end (response finished before the socket) from a client that went
 * away. Listening on `request.raw` would be wrong — it fires when the body
 * finishes being read.
 */
export function wireClientDisconnect(
  res: { on(event: "close", cb: () => void): void; writableFinished: boolean },
  controller: AbortController,
): void {
  res.on("close", () => {
    if (!res.writableFinished) controller.abort();
  });
}

export async function chatRoutes(
  app: FastifyInstance,
  deps: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; store?: AccountStore } = {},
): Promise<void> {
  app.post<{ Body: ChatBody }>("/v1/chat/completions", { schema: bodySchema }, async (request, reply) => {
    const body = request.body;
    // Correlates every line of this turn with the reqId Fastify already logs. The
    // request log carries it; the runner and the upstream layer get this same logger.
    const log = request.log;
    const requestStart = Date.now();
    log.debug(
      {
        model: body.model,
        stream: Boolean(body.stream),
        messages: body.messages?.length ?? 0,
        tools: Array.isArray(body.tools) ? body.tools.length : 0,
        reasoning_effort: body.reasoning_effort ?? null,
      },
      "chat request",
    );

    const warningCollector = new WarningCollector();
    for (const key of Object.keys(body)) {
      if (key === "n") {
        warningCollector.add("n", t("warn.ignoredFieldN"));
      } else if (DECLARED_IGNORED_FIELDS.includes(key)) {
        warningCollector.add(key, t("warn.ignoredField", { field: key }));
      } else if (!KNOWN_BODY_FIELDS.has(key)) {
        warningCollector.add(key, t("warn.unrecognizedField", { field: key }));
      }
    }

    if (body.stream_options && typeof body.stream_options === "object" && !Array.isArray(body.stream_options)) {
      for (const optKey of Object.keys(body.stream_options)) {
        if (optKey !== "include_usage") {
          warningCollector.add(
            `stream_options.${optKey}`,
            t("warn.unrecognizedField", { field: `stream_options.${optKey}` }),
          );
        }
      }
    }

    if (
      body.max_tokens !== undefined &&
      body.max_completion_tokens !== undefined &&
      body.max_tokens !== body.max_completion_tokens
    ) {
      log.warn(
        { model: body.model, max_tokens: body.max_tokens, max_completion_tokens: body.max_completion_tokens },
        "conflicting max_tokens and max_completion_tokens",
      );
      const mapped = toOpenAIErrorBody(
        new Error(
          `Conflicting max_tokens (${body.max_tokens}) and max_completion_tokens (${body.max_completion_tokens}): both fields were provided with different values`,
        ),
        400,
      );
      reply.status(400).send(mapped.body);
      return;
    }
    const effectiveMaxTokens = body.max_completion_tokens ?? body.max_tokens;

    const store = deps.store ?? getStore(deps.env);
    const activeIds = new Set(
      store
        .listAccounts()
        .filter((account) => account.enabled && account.status !== "invalid")
        .map((account) => account.id),
    );

    if (!getPublicModels(activeIds, requestStart).some((model) => model.id === body.model)) {
      log.warn({ model: body.model }, "model not in catalog");
      const mapped = toOpenAIErrorBody(new Error(t("chat.modelNotFound", { model: body.model })), 404);
      reply.status(404).send(mapped.body);
      return;
    }

    let effort: ReasoningEffort;
    try {
      effort = normalizeEffort(body.reasoning_effort);
    } catch (error) {
      if (error instanceof InvalidEffortError) {
        log.warn({ model: body.model, err: error.message }, "invalid reasoning_effort");
        const mapped = toOpenAIErrorBody(error, 400);
        reply.status(mapped.status).send(mapped.body);
        return;
      }
      throw error;
    }
    const runtimeModel = resolveRuntimeModel(body.model, effort, activeIds, requestStart);

    let contents;
    let systemInstruction: string;
    try {
      // Native Gemini rejects an unsigned functionCall history; the 3p bridge does not
      // care. Strictness only pays where the rule exists.
      const parsedContents = toContents(body.messages, {
        strictThoughtSignatures: runtimeModel.startsWith("gemini-"),
      });
      contents = parsedContents.contents;
      systemInstruction = parsedContents.systemInstruction;
      warningCollector.addAll(parsedContents.diagnostics);
    } catch (error) {
      log.warn(
        { model: body.model, err: error instanceof Error ? error.message : String(error) },
        "invalid messages",
      );
      const mapped = toOpenAIErrorBody(error, 400);
      reply.status(mapped.status).send(mapped.body);
      return;
    }

    const tools = extractToolDefs(body);
    const { declarations, diagnostics: toolDiagnostics } = buildFunctionDeclarations(tools, runtimeModel);
    warningCollector.addAll(toolDiagnostics);
    // `toolInstruction` already implements the spec table: `auto`/absent -> null;
    // `none`/`required`/named -> instruction without a fence. There is nothing
    // left to suppress — the old guard nullified all three cases and disabled
    // the emulation.
    const instruction = toolInstruction(tools, body.tool_choice);
    const system = instruction ? `${systemInstruction}\n\n${instruction}` : systemInstruction;

    let stopSequences: string[] | undefined;
    if (typeof body.stop === "string") {
      if (body.stop.length > 0) {
        stopSequences = [body.stop];
      } else {
        warningCollector.add("stop", t("warn.invalidStop"));
      }
    } else if (Array.isArray(body.stop)) {
      const valid = body.stop.filter((s): s is string => typeof s === "string" && s.length > 0);
      if (valid.length > 0) {
        stopSequences = valid;
      } else if (body.stop.length > 0) {
        warningCollector.add("stop", t("warn.invalidStop"));
      }
    } else if (body.stop !== undefined && body.stop !== null) {
      warningCollector.add("stop", t("warn.invalidStop"));
    }

    if (stopSequences && stopSequences.length > 0) {
      warningCollector.add("stop", t("warn.unverifiedStop"));
    } else {
      stopSequences = undefined;
    }

    const responseFormatConfig = buildResponseFormatConfig(
      body.response_format,
      isGenerationConfigMapEnabled(deps.env),
    );
    warningCollector.addAll(responseFormatConfig.warnings);

    const enableWebSearch = Boolean(
      body.web_search === true ||
      body.web_search_options !== undefined ||
      hasWebSearchTool(body) ||
      deps.env?.ANTIGRAVITY_SEARCH_AUTO === "true" ||
      process.env.ANTIGRAVITY_SEARCH_AUTO === "true",
    );

    if (enableWebSearch && !runtimeModel.startsWith("gemini-")) {
      warningCollector.add("web_search", t("warn.searchUnsupportedModel"));
    }

    // The injected store (buildServer) must win: the runtime.ts singletons
    // exist for the production entrypoint, not for the route under test.
    const accounts = deps.store
      ? new AccountService({ store: deps.store, env: deps.env, fetchImpl: deps.fetchImpl, logger: log })
      : getAccountService(deps.env, log);
    const allActiveDenied = (): boolean =>
      activeIds.size > 0 &&
      [...activeIds].every((id) => accounts.getModelAccess(id, runtimeModel) === "denied");
    if (allActiveDenied()) {
      log.warn({ model: body.model, runtimeModel }, "model denied across active pool");
      const mapped = toOpenAIErrorBody(new Error(t("chat.modelNotFound", { model: body.model })), 404);
      reply.status(404).send(mapped.body);
      return;
    }
    // One registry per server: a conversation must keep its cascade id and its account
    // across requests, and this handler builds a runner per request.
    const runner = new TurnRunner({
      accounts,
      env: deps.env,
      fetchImpl: deps.fetchImpl,
      logger: log,
      identities: getConversationRegistry(),
    });
    const turnInput = {
      runtimeModel,
      contents,
      systemInstruction: system,
      effort,
      tools: declarations,
      maxTokens: effectiveMaxTokens,
      temperature: body.temperature,
      topP: body.top_p,
      topK: body.top_k,
      stopSequences,
      responseMimeType: responseFormatConfig.responseMimeType,
      responseSchema: responseFormatConfig.responseSchema,
      enableWebSearch: enableWebSearch && runtimeModel.startsWith("gemini-"),
    };

    // The signal comes from the `reply`, never from `request.signal`: the latter
    // is derived from the IncomingMessage `close`, which fires as soon as the
    // request body finishes being read (~0ms), not when the client disconnects.
    // Chaining it cancelled the upstream call on every request, before it left.
    // `writableFinished` distinguishes the normal end of the response from a
    // client that vanished.
    const disconnect = new AbortController();
    wireClientDisconnect(reply.raw, disconnect);

    if (!body.stream) {
      try {
        const { result, accountId } = await runner.run(turnInput, { signal: disconnect.signal });
        log.info(
          {
            model: body.model,
            runtimeModel,
            accountId,
            stream: false,
            finishReason: result.finishReason,
            toolCalls: result.toolCalls.length,
            tokens: result.usage?.total_tokens ?? null,
            elapsedMs: Date.now() - requestStart,
          },
          "chat completed",
        );
        reply.status(200).send(buildCompletion(result, body.model, warningCollector.toArray()));
      } catch (error) {
        // The client's own verdict: log it as an abort and answer 499 best-effort — the
        // socket may already be gone, and relaying any upstream-style failure (the old
        // status-0 client_error) is what crashed the reply (measured, 2026-10-16).
        if (error instanceof ClientDisconnectedError) {
          log.info(
            { model: body.model, runtimeModel, stream: false, elapsedMs: Date.now() - requestStart },
            "client disconnected",
          );
          if (!reply.raw.destroyed) {
            reply.status(499).send(toOpenAIErrorBody(error, 499).body);
          }
          return;
        }
        const poolDetail = poolDetailMessage(
          body.model,
          accounts.poolSummary(runtimeModel).soonestCooldownUntil,
        );
        const mapped = mapTurnError(
          error,
          body.model,
          error instanceof AllAccountsFailedError ? 503 : 502,
          poolDetail,
          error instanceof AllAccountsFailedError && error.failures.length === 0 && allActiveDenied(),
        );
        log.warn(
          {
            model: body.model,
            runtimeModel,
            status: mapped.status,
            kind: error instanceof RequestRefusedError ? "request_refused" : error instanceof UpstreamError ? error.kind : "pool",
            detail: (mapped.body.error as { message?: string }).message,
            elapsedMs: Date.now() - requestStart,
          },
          "chat failed",
        );
        reply.status(mapped.status).send(mapped.body);
      }
      return;
    }

    const id = `chatcmpl-${randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    let started = false;
    let roleSent = false;

    const flushHead = (): void => {
      if (started) return;
      started = true;
      reply.hijack();
      // x-accel-buffering: proxies buffer SSE by default, which would undo the
      // point of flushing early.
      reply.raw.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        "x-accel-buffering": "no",
      });
    };

    // The patience hybrid: hold the head for a moment so instant failures (empty pool,
    // validation) keep their real HTTP status — the answers that end the client's retry
    // loop (4e93d50) — but stop starving a client whose turn is simply slow: after the
    // patience the head goes out with the OpenAI-shaped role frame, and a failure that
    // arrives later becomes an error frame inside the 200.
    let patienceTimer: ReturnType<typeof setTimeout> | null = null;
    const cancelPatience = (): void => {
      if (patienceTimer !== null) {
        clearTimeout(patienceTimer);
        patienceTimer = null;
      }
    };
    const patienceMs = getStreamFlushPatienceMs(deps.env);
    if (patienceMs === 0) {
      flushHead();
      roleSent = true;
      reply.raw.write(sseEvent(buildChunk(id, body.model, created, { role: "assistant", content: "" }, null)));
    } else {
      patienceTimer = setTimeout(() => {
        patienceTimer = null;
        if (disconnect.signal.aborted) return;
        flushHead();
        roleSent = true;
        reply.raw.write(sseEvent(buildChunk(id, body.model, created, { role: "assistant", content: "" }, null)));
      }, patienceMs);
    }

    const writeChunk = (
      delta: Record<string, unknown>,
      finish: string | null,
      chunkOpts?: { warnings?: Warning[] },
    ): void => {
      cancelPatience();
      flushHead();
      const payload = roleSent ? delta : { role: "assistant", ...delta };
      roleSent = true;
      reply.raw.write(sseEvent(buildChunk(id, body.model, created, payload, finish, chunkOpts)));
    };

    try {
      const { result, accountId } = await runner.run(turnInput, {
        signal: disconnect.signal,
        onReasoningDelta: (text) => {
          if (disconnect.signal.aborted || reply.raw.destroyed) {
            throw new ClientDisconnectedError(t("chat.clientDisconnected"));
          }
          writeChunk({ reasoning_content: text }, null);
        },
        onDelta: (text) => {
          if (disconnect.signal.aborted || reply.raw.destroyed) {
            throw new ClientDisconnectedError(t("chat.clientDisconnected"));
          }
          writeChunk({ content: text }, null);
        },
      });
      for (const [index, call] of result.toolCalls.entries()) {
        writeChunk(
          {
            tool_calls: [
              {
                index,
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: call.arguments },
                // Only when present: keeps the frame identical to today's without a signature.
                ...(call.thoughtSignature ? { thoughtSignature: call.thoughtSignature } : {}),
              },
            ],
          },
          null,
        );
      }
      const allWarnings: Warning[] = [];
      if (result.warnings && result.warnings.length > 0) {
        allWarnings.push(...result.warnings);
      }
      for (const w of warningCollector.toArray()) {
        if (!allWarnings.some((existing) => existing.field === w.field && existing.reason === w.reason)) {
          allWarnings.push(w);
        }
      }

      const structuredGrounding = result.groundingMetadata
        ? extractStructuredGrounding(result.groundingMetadata)
        : undefined;
      const finalDelta = structuredGrounding ? { grounding_metadata: structuredGrounding } : {};
      writeChunk(finalDelta, result.finishReason, allWarnings.length > 0 ? { warnings: allWarnings } : undefined);

      if (body.stream_options?.include_usage === true) {
        const usageChunk = buildChunk({
          id,
          model: body.model,
          created,
          choices: [],
          usage: result.usage ?? undefined,
          warnings: allWarnings.length > 0 ? allWarnings : undefined,
        });
        reply.raw.write(sseEvent(usageChunk));
      }

      reply.raw.write(SSE_DONE);
      log.info(
        {
          model: body.model,
          runtimeModel,
          accountId,
          stream: true,
          finishReason: result.finishReason,
          toolCalls: result.toolCalls.length,
          tokens: result.usage?.total_tokens ?? null,
          elapsedMs: Date.now() - requestStart,
        },
        "chat completed",
      );
    } catch (error) {
      // The client's own verdict mid-stream: the socket is gone, so there is nobody to
      // tell. Log the abort and let the finally end the (dead) response — writing an
      // error frame here would go nowhere (measured, 2026-10-16).
      if (error instanceof ClientDisconnectedError) {
        log.info(
          {
            model: body.model,
            runtimeModel,
            stream: true,
            elapsedMs: Date.now() - requestStart,
            headersSent: started,
          },
          "client disconnected",
        );
        return;
      }
      const poolDetail = poolDetailMessage(
        body.model,
        accounts.poolSummary(runtimeModel).soonestCooldownUntil,
      );
      const mapped = mapTurnError(
        error,
        body.model,
        error instanceof AllAccountsFailedError ? 503 : 502,
        poolDetail,
        error instanceof AllAccountsFailedError && error.failures.length === 0 && allActiveDenied(),
      );
      log.warn(
        {
          model: body.model,
          runtimeModel,
          status: mapped.status,
          kind: error instanceof RequestRefusedError ? "request_refused" : error instanceof UpstreamError ? error.kind : "pool",
          detail: (mapped.body.error as { message?: string }).message,
          headersSent: started,
          elapsedMs: Date.now() - requestStart,
        },
        "chat failed",
      );
      if (started) {
        // Headers already on the wire: the error becomes a frame, followed by an
        // explicit [DONE] so the client does not read the silence as a truncated
        // stream.
        reply.raw.write(sseEvent({ error: mapped.body.error }));
        reply.raw.write(SSE_DONE);
      } else {
        reply.status(mapped.status).send(mapped.body);
        return;
      }
    } finally {
      // A failure that pre-empted the timer must not fire it on a replied response.
      cancelPatience();
      if (started) reply.raw.end();
    }
  });
}
