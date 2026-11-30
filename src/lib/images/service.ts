import { endpointCandidates, getMaxFailoverAttempts, getUpstreamTimeoutMs } from "../../config/index.js";
import type { AccountService } from "../accounts/service.js";
import {
  classifyUpstream,
  ClientDisconnectedError,
  isDefinitive,
  UpstreamError,
} from "../antigravity/errors.js";
import { antigravityHeaders } from "../antigravity/rpc.js";
import { failureScope } from "../antigravity/scope.js";
import { AllAccountsFailedError } from "../chat/turn.js";
import { noopLogger, type Logger } from "../logger.js";
import { buildImageEnvelope, parseAspectRatio } from "./envelope.js";

export { AllAccountsFailedError } from "../chat/turn.js";

/**
 * The model every image request is routed with. It names the quota family the account is
 * benched on, so a failure here never parks the whole account: `gemini-` is draining, and
 * `3p-` was never asked.
 */
const IMAGE_MODEL = "gemini-3.1-flash-image";

export interface GenerateImageResult {
  b64Json: string;
  revisedPrompt: string;
  mimeType?: string;
}

export interface GenerateImageOptions {
  size?: string;
  model?: string;
  n?: number;
  signal?: AbortSignal;
}

export interface ImageServiceDeps {
  accountService: AccountService;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
}

export class ImageService {
  private readonly logger: Logger;

  constructor(private readonly deps: ImageServiceDeps) {
    this.logger = deps.logger ?? noopLogger;
  }

  private applyFailure(accountId: string, error: UpstreamError): void {
    const service = this.deps.accountService as unknown as Record<string, unknown>;
    if (typeof service.applyFailure === "function") {
      // The model travels with the verdict so the bench lands on its family, not on the
      // account: an image request that drained `gemini-` says nothing about `3p-`.
      (service.applyFailure as (id: string, failure: UpstreamError, model?: string) => void)(
        accountId,
        error,
        IMAGE_MODEL,
      );
    } else if (typeof service.markCooldown === "function") {
      service.markCooldown(accountId, error);
    }

    if (error.status === 429 && typeof service.refreshQuota === "function") {
      void (service.refreshQuota as (id: string) => Promise<unknown>)(accountId).catch(() => undefined);
    }
  }

  private clearCooldown(accountId: string): void {
    const service = this.deps.accountService as unknown as Record<string, unknown>;
    if (typeof service.clearCooldown === "function") {
      (service.clearCooldown as (id: string, model?: string) => void)(accountId, IMAGE_MODEL);
    }
  }

  private denyModel(accountId: string): void {
    const service = this.deps.accountService as unknown as Record<string, unknown>;
    if (typeof service.denyModel === "function") {
      (service.denyModel as (id: string, model: string) => void)(accountId, IMAGE_MODEL);
    }
  }

  private markUsed(accountId: string): void {
    const service = this.deps.accountService as unknown as Record<string, unknown>;
    if (typeof service.markUsed === "function") {
      service.markUsed(accountId);
    }
  }

  async generate(prompt: string, options?: GenerateImageOptions): Promise<GenerateImageResult[]> {
    const count = options?.n !== undefined && options.n > 0 ? options.n : 1;
    const results: GenerateImageResult[] = [];

    for (let i = 0; i < count; i++) {
      if (options?.signal?.aborted) {
        throw new ClientDisconnectedError();
      }
      const single = await this.generateSingle(prompt, options);
      results.push(single);
    }

    return results;
  }

  private async generateSingle(prompt: string, options?: GenerateImageOptions): Promise<GenerateImageResult> {
    const candidates = await this.deps.accountService.orderFor(IMAGE_MODEL);
    if (!candidates || candidates.length === 0) {
      throw new AllAccountsFailedError([]);
    }

    const { aspectRatio, warning } = parseAspectRatio(options?.size);
    if (warning) {
      this.logger.warn({ warning, size: options?.size }, "image size warning");
    }

    const failures: Array<{
      accountId: string;
      kind: string;
      message: string;
      retryAfterMs?: number | null;
      appealUrl?: string | null;
    }> = [];
    let definitiveError: UpstreamError | null = null;

    for (const candidate of candidates.slice(0, getMaxFailoverAttempts(this.deps.env))) {
      if (options?.signal?.aborted) {
        throw new ClientDisconnectedError();
      }

      const releaseInFlight = this.deps.accountService.acquireInFlight?.(candidate.id);
      try {
        const fresh = await this.deps.accountService.ensureFresh(candidate);
        const projectId = fresh.projectId || "aicode-consumers";
        const envelope = buildImageEnvelope({
          projectId,
          prompt,
          aspectRatio,
        });

        const headers = antigravityHeaders(fresh.accessToken ?? "", { env: this.deps.env });
        const body = JSON.stringify(envelope);

        const result = await this.executeUpstream(candidate.id, headers, body, prompt, options?.signal);
        this.markUsed(candidate.id);
        // Serving the family is the evidence its wait is over.
        this.clearCooldown(candidate.id);
        return result;
      } catch (error) {
        if (error instanceof ClientDisconnectedError) {
          throw error;
        }

        if (error instanceof UpstreamError) {
          if (error.kind === "client_error" && error.message.includes("Safety violation")) {
            throw error;
          }

          if (isDefinitive(error.kind)) {
            definitiveError ??= error;
            // Only model/license refusals exclude the account; client payload errors do not.
            if (error.kind === "model_not_found" || error.kind === "license") {
              this.denyModel(candidate.id);
            }
          }

          // A verdict any account would repeat is not this account's, so it benches
          // nothing: cooling on it is what took three accounts out of the pool per request
          // on 2026-11-15. The loop still tries the next account, as the chat path does.
          if (failureScope(error) === "account") {
            this.applyFailure(candidate.id, error);
          }
          failures.push({
            accountId: candidate.id,
            kind: error.kind,
            message: error.message,
            retryAfterMs: error.retryAfterMs,
            appealUrl: error.appealUrl,
          });
          continue;
        }

        throw error;
      } finally {
        releaseInFlight?.();
      }
    }

    const definitive = definitiveError;
    if (definitive && failures.every((failure) => failure.kind === definitive.kind)) {
      throw definitive;
    }

    throw new AllAccountsFailedError(failures);
  }

  private async executeUpstream(
    accountId: string,
    headers: Record<string, string>,
    body: string,
    prompt: string,
    signal?: AbortSignal,
  ): Promise<GenerateImageResult> {
    const endpoints = endpointCandidates(this.deps.env);
    const timeoutMs = getUpstreamTimeoutMs(this.deps.env);
    const fetchImpl = this.deps.fetchImpl ?? fetch;

    let lastError: UpstreamError | null = null;

    for (const endpoint of endpoints) {
      if (signal?.aborted) throw new ClientDisconnectedError();

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;

      let response: Response;
      try {
        response = await fetchImpl(`${endpoint}/v1internal:generateContent`, {
          method: "POST",
          headers,
          body,
          signal: combinedSignal,
        });
      } catch (err) {
        clearTimeout(timer);
        if (signal?.aborted) throw new ClientDisconnectedError();
        if (controller.signal.aborted) {
          lastError = new UpstreamError("server_error", 0, "Upstream request timed out");
          continue;
        }
        lastError = new UpstreamError(
          "server_error",
          0,
          err instanceof Error ? err.message : "Transport error",
        );
        continue;
      } finally {
        clearTimeout(timer);
      }

      if (response.ok) {
        const data = (await response.json()) as any;

        const promptBlock =
          data?.response?.promptFeedback?.blockReason ??
          data?.promptFeedback?.blockReason;
        const candidate = data?.response?.candidates?.[0] ?? data?.candidates?.[0];
        const candidateBlock = candidate?.promptFeedback?.blockReason;
        const finishReason = candidate?.finishReason;

        if (promptBlock || candidateBlock || finishReason === "SAFETY") {
          throw new UpstreamError("client_error", 400, "Safety violation");
        }

        const parts = candidate?.content?.parts ?? candidate?.parts ?? [];
        let b64Json: string | undefined;
        let mimeType = "image/jpeg";
        for (const part of parts) {
          if (part?.inlineData?.data) {
            b64Json = part.inlineData.data;
            if (part?.inlineData?.mimeType) {
              mimeType = part.inlineData.mimeType;
            }
            break;
          }
        }

        if (!b64Json) {
          throw new UpstreamError("server_error", 500, "No image data returned by upstream");
        }

        const textPart = parts.find((p: any) => typeof p?.text === "string" && p.text.trim().length > 0);
        const revisedPrompt = textPart?.text?.trim() || prompt;

        return { b64Json, revisedPrompt, mimeType };
      }

      const text = await response.text();
      if (/SAFETY|PROHIBITED_CONTENT|blockReason/i.test(text)) {
        throw new UpstreamError("client_error", 400, "Safety violation");
      }

      const error = classifyUpstream(response.status, text);
      lastError = error;

      if (
        response.status === 429 ||
        response.status >= 500 ||
        error.kind === "auth" ||
        error.kind === "validation_required" ||
        // An account block travels with the account, not with the channel.
        error.kind === "account_blocked" ||
        isDefinitive(error.kind)
      ) {
        break;
      }
    }

    throw lastError ?? new UpstreamError("server_error", 0, "No endpoint available");
  }
}
