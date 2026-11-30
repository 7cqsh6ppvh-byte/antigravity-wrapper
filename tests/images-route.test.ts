import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyAccountCatalog, resetRegistryForTests } from "../src/config/models.js";
import { buildServer } from "../src/server.js";
import { AccountStore } from "../src/lib/accounts/store.js";
import { getAccountService, getStore, resetRuntime } from "../src/lib/runtime.js";
import { TOS_VIOLATION_BODY } from "./fixtures/tos.js";

describe("POST /v1/images/generations", () => {
  let store: AccountStore;

  function buildTestServer(fetchImpl?: typeof fetch) {
    return buildServer("test-key", { store, fetchImpl: fetchImpl as any, logger: false });
  }

  beforeEach(() => {
    store = new AccountStore(":memory:");
    store.upsertAccount({
      id: "acc-1",
      email: "test@example.com",
      refreshToken: "r",
      accessToken: "tok",
      accessExpiresAt: Date.now() + 3_600_000,
      projectId: "aicode-consumers",
    });
  });

  afterEach(() => {
    store.close();
    resetRegistryForTests();
  });

  it("rejects request without prompt with 400", async () => {
    const server = buildTestServer();
    const res = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: {},
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/prompt/i);
  });

  it("rejects request with empty prompt with 400", async () => {
    const server = buildTestServer();
    const res = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "   " },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/prompt/i);
  });

  it("answers 403 accounts_blocked when the upstream blocked the only account", async () => {
    // The image route shares the pool, so a block there must read the same way it does on
    // chat: final and named, not a retryable 503.
    const blocked = vi.fn(async () => new Response(TOS_VIOLATION_BODY, { status: 403 })) as unknown as typeof fetch;
    const server = buildTestServer(blocked);
    const res = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "a cat" },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("accounts_blocked");
    expect(store.getAccount("acc-1")?.status).toBe("invalid");
  });

  it("rejects request with prompt exceeding 4000 characters with 400", async () => {
    const server = buildTestServer();
    const res = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "a".repeat(4001) },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/prompt/i);
  });

  it("rejects unknown model with 400", async () => {
    const server = buildTestServer();
    const res = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "A cat", model: "dall-e-3" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/not supported/i);
  });

  it("rejects invalid n with 400", async () => {
    const server = buildTestServer();
    const resTooLarge = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "A cat", n: 5 },
    });
    expect(resTooLarge.statusCode).toBe(400);

    const resTooSmall = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "A cat", n: 0 },
    });
    expect(resTooSmall.statusCode).toBe(400);
  });

  it("returns 200 with b64_json on valid request", async () => {
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        response: {
          candidates: [
            { content: { parts: [{ inlineData: { mimeType: "image/jpeg", data: "base64-cat-image" } }] } },
          ],
        },
      }),
    });

    const server = buildTestServer(mockFetch as any);
    const res = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "A cat", model: "gemini-3.1-flash-image", response_format: "b64_json" },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0].b64_json).toBe("base64-cat-image");
    expect(body.created).toBeTypeOf("number");
  });

  it("returns Data URI when response_format is url", async () => {
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        response: {
          candidates: [
            { content: { parts: [{ inlineData: { mimeType: "image/jpeg", data: "base64-cat-image" } }] } },
          ],
        },
      }),
    });

    const server = buildTestServer(mockFetch as any);
    const res = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "A cat", response_format: "url" },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data[0].url).toBe("data:image/jpeg;base64,base64-cat-image");
  });

  it("defaults to gemini-3.1-flash-image when model is omitted", async () => {
    let capturedBody: any;
    const mockFetch = async (_url: string, init: any) => {
      capturedBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          response: {
            candidates: [
              { content: { parts: [{ inlineData: { mimeType: "image/jpeg", data: "default-model-image" } }] } },
            ],
          },
        }),
      };
    };

    const server = buildTestServer(mockFetch as any);
    const res = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "Sunset" },
    });

    expect(res.statusCode).toBe(200);
    expect(capturedBody.model).toBe("gemini-3.1-flash-image");
  });

  it("generates multiple images when n > 1", async () => {
    let callCount = 0;
    const mockFetch = async () => {
      callCount++;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          response: {
            candidates: [
              { content: { parts: [{ inlineData: { mimeType: "image/jpeg", data: `image-${callCount}` } }] } },
            ],
          },
        }),
      };
    };

    const server = buildTestServer(mockFetch as any);
    const res = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "Two puppies", model: "gemini-3.1-flash-image", n: 2 },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data).toHaveLength(2);
    expect(body.data[0].b64_json).toBe("image-1");
    expect(body.data[1].b64_json).toBe("image-2");
    expect(callCount).toBe(2);
  });

  it("maps upstream safety violation to 400", async () => {
    const mockFetch = async () => ({
      ok: false,
      status: 400,
      text: async () => "SAFETY: Prohibited content detected",
    });

    const server = buildTestServer(mockFetch as any);
    const res = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "unsafe prompt" },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.type).toBe("invalid_request_error");
    expect(res.json().error.code).toBe("content_policy_violation");
  });

  it("rejects non-string prompt with 400", async () => {
    const server = buildTestServer();
    const res = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: 12345 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/prompt/i);
  });

  it("rejects non-string size with 400", async () => {
    const server = buildTestServer();
    const res = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "A cat", size: 1024 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/size/i);
  });

  it("rejects non-integer n with 400", async () => {
    const server = buildTestServer();
    const res = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "A cat", n: 2.5 },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/n/i);
  });

  it("rejects unsupported response_format with 400", async () => {
    const server = buildTestServer();
    const res = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "A cat", response_format: "webp" },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(/response_format/i);
  });

  it("translates size parameter into upstream aspectRatio", async () => {
    let capturedBody: any;
    const mockFetch = async (_url: string, init: any) => {
      capturedBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          response: {
            candidates: [
              { content: { parts: [{ inlineData: { mimeType: "image/jpeg", data: "landscape-image" } }] } },
            ],
          },
        }),
      };
    };

    const server = buildTestServer(mockFetch as any);
    const res = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "A wide beach", size: "1792x1024" },
    });

    expect(res.statusCode).toBe(200);
    expect(capturedBody.request.generationConfig.imageConfig.aspectRatio).toBe("16:9");
  });

  it("maps upstream 500 error to 502/500 with OpenAI error body", async () => {
    const mockFetch = async () => ({
      ok: false,
      status: 500,
      text: async () => "Internal Server Error",
    });

    const server = buildTestServer(mockFetch as any);
    const res = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "A cat" },
    });

    expect(res.statusCode).toBeGreaterThanOrEqual(500);
    expect(res.json().error.type).toBe("server_error");
  });

  it("answers 404 model_not_found without calling fetchImpl when active accounts lack gemini-3.1-flash-image", async () => {
    applyAccountCatalog("acc-1", [
      {
        id: "gemini-3.8-flash-medium",
        displayName: "Gemini 3.8 Flash (Medium)",
        maxTokens: 1_048_576,
        maxOutputTokens: 65_536,
        supportsThinking: true,
        thinkingBudget: -1,
      },
    ]);
    const mockFetch = vi.fn();
    const server = buildTestServer(mockFetch as any);
    const res = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "A cat" },
    });

    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatchObject({
      type: "invalid_request_error",
      code: "model_not_found",
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("answers 429 rate_limit_error for cooling capable account, and 400 invalid_request_error for empty pool", async () => {
    applyAccountCatalog("acc-1", [
      {
        id: "gemini-3.1-flash-image",
        displayName: "Gemini 3.1 Flash Image",
        maxTokens: null,
        maxOutputTokens: null,
        supportsThinking: false,
        thinkingBudget: null,
      },
    ]);
    store.recordFailure("acc-1", {
      scope: "gemini-",
      kind: "quota",
      until: Date.now() + 2 * 3_600_000 + 30_000,
      reason: "quota wall",
    });
    const mockFetch = vi.fn();
    const server = buildTestServer(mockFetch as any);

    const coolingRes = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "A cat" },
    });
    expect(coolingRes.statusCode).toBe(429);
    expect(coolingRes.json().error).toMatchObject({
      type: "rate_limit_error",
      code: "rate_limit_exceeded",
    });
    expect(coolingRes.json().error.message).toMatch(/~2h/i);
    expect(mockFetch).not.toHaveBeenCalled();

    store.removeAccount("acc-1");
    const emptyRes = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "A cat" },
    });
    expect(emptyRes.statusCode).toBe(400);
    expect(emptyRes.json().error.type).toBe("invalid_request_error");
    expect(emptyRes.json().error.message).toMatch(/no account in the pool can serve it/i);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("answers 404 on first-pass upstream 404 across capable accounts and 404 model_not_found on repeat", async () => {
    store.upsertAccount({
      id: "acc-2",
      email: "test2@example.com",
      refreshToken: "r2",
      accessToken: "tok2",
      accessExpiresAt: Date.now() + 3_600_000,
      projectId: "aicode-consumers",
    });
    const imageEntry = {
      id: "gemini-3.1-flash-image",
      displayName: "Gemini 3.1 Flash Image",
      maxTokens: null,
      maxOutputTokens: null,
      supportsThinking: false,
      thinkingBudget: null,
    };
    applyAccountCatalog("acc-1", [imageEntry]);
    applyAccountCatalog("acc-2", [imageEntry]);

    const mockFetch = vi.fn(async () => ({
      ok: false,
      status: 404,
      text: async () => '{"error":{"message":"Requested entity was not found."}}',
    }));
    const server = buildTestServer(mockFetch as any);

    const first = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "A cat" },
    });
    expect(first.statusCode).toBe(404);
    expect(first.json().error).toMatchObject({
      type: "invalid_request_error",
      code: "model_not_found",
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);

    const second = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "A cat" },
    });
    expect(second.statusCode).toBe(404);
    expect(second.json().error).toMatchObject({
      type: "invalid_request_error",
      code: "model_not_found",
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("answers 403 on first-pass upstream 403 license across capable accounts and 404 model_not_found on repeat", async () => {
    store.upsertAccount({
      id: "acc-2",
      email: "test2@example.com",
      refreshToken: "r2",
      accessToken: "tok2",
      accessExpiresAt: Date.now() + 3_600_000,
      projectId: "aicode-consumers",
    });
    const imageEntry = {
      id: "gemini-3.1-flash-image",
      displayName: "Gemini 3.1 Flash Image",
      maxTokens: null,
      maxOutputTokens: null,
      supportsThinking: false,
      thinkingBudget: null,
    };
    applyAccountCatalog("acc-1", [imageEntry]);
    applyAccountCatalog("acc-2", [imageEntry]);

    const mockFetch = vi.fn(async () => ({
      ok: false,
      status: 403,
      text: async () => '{"error":{"message":"User does not have a valid license of this product."}}',
    }));
    const server = buildTestServer(mockFetch as any);

    const first = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "A cat" },
    });
    expect(first.statusCode).toBe(403);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    const second = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "A cat" },
    });
    expect(second.statusCode).toBe(404);
    expect(second.json().error).toMatchObject({
      type: "invalid_request_error",
      code: "model_not_found",
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("answers 400 invalid_request_error (not 404) when the only active account has projectId null", async () => {
    store.removeAccount("acc-1");
    store.upsertAccount({
      id: "acc-pending",
      email: "pending@example.com",
      refreshToken: "r",
      accessToken: "tok",
      accessExpiresAt: Date.now() + 3_600_000,
      projectId: null,
    });
    const mockFetch = vi.fn();
    const server = buildTestServer(mockFetch as any);

    const res = await server.inject({
      method: "POST",
      url: "/v1/images/generations",
      headers: { authorization: "Bearer test-key" },
      payload: { prompt: "A cat" },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.type).toBe("invalid_request_error");
    expect(res.json().error.message).toMatch(/no account in the pool can serve it/i);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("uses the shared getAccountService singleton in production when deps.store and deps.fetchImpl are omitted", async () => {
    resetRuntime();
    let dir: string | null = null;
    let server: ReturnType<typeof buildServer> | null = null;

    try {
      dir = mkdtempSync(join(tmpdir(), "agw-img-singleton-"));
      const env = { DB_PATH: join(dir, "t.db") };
      const singletonStore = getStore(env);
      const singletonService = getAccountService(env);
      server = buildServer("test-key", { env, logger: false });

      singletonStore.upsertAccount({
        id: "acc-singleton",
        email: "singleton@example.com",
        refreshToken: "r",
        accessToken: "tok",
        accessExpiresAt: Date.now() + 3_600_000,
        projectId: "aicode-consumers",
      });
      applyAccountCatalog("acc-singleton", [
        {
          id: "gemini-3.1-flash-image",
          displayName: "Gemini 3.1 Flash Image",
          maxTokens: null,
          maxOutputTokens: null,
          supportsThinking: false,
          thinkingBudget: null,
        },
      ]);
      singletonStore.recordFailure("acc-singleton", {
        scope: "gemini-",
        kind: "quota",
        until: Date.now() + 2 * 3_600_000 + 30_000,
        reason: "quota wall",
      });

      const getModelAccessSpy = vi.spyOn(singletonService, "getModelAccess");
      const orderForSpy = vi.spyOn(singletonService, "orderFor");
      const poolSummarySpy = vi.spyOn(singletonService, "poolSummary");

      const res = await server.inject({
        method: "POST",
        url: "/v1/images/generations",
        headers: { authorization: "Bearer test-key" },
        payload: { prompt: "A cat" },
      });

      expect(res.statusCode).toBe(429);
      expect(getModelAccessSpy).toHaveBeenCalledWith("acc-singleton", "gemini-3.1-flash-image");
      expect(orderForSpy).toHaveBeenCalledWith("gemini-3.1-flash-image");
      expect(poolSummarySpy).toHaveBeenCalledWith("gemini-3.1-flash-image");
    } finally {
      await server?.close();
      resetRuntime();
      if (dir !== null) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });
});
