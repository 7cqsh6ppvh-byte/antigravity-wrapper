import { describe, expect, it, vi } from "vitest";
import { ClientDisconnectedError } from "../src/lib/antigravity/errors.js";
import { AllAccountsFailedError, RequestRefusedError, TurnRunner } from "../src/lib/chat/turn.js";
import type { AccountService } from "../src/lib/accounts/service.js";
import type { AccountSnapshot } from "../src/lib/accounts/store.js";
import { captureLogger } from "./fixtures/logger.js";
import { TOS_VIOLATION_BODY } from "./fixtures/tos.js";
import { ConversationRegistry } from "../src/lib/chat/identity.js";

function snapshot(id: string): AccountSnapshot {
  return {
    id,
    email: `${id}@x.com`,
    refreshToken: "r",
    accessToken: `tok-${id}`,
    accessExpiresAt: Date.now() + 3_600_000,
    projectId: "p",
    status: "active",
    cooldownUntil: null,
    lastError: null,
    quotaSummaryError: null,
    paidTierId: null,
    paidTierName: null,
    enabled: true,
    priority: 0,
    createdAt: 0,
    lastUsedAt: null,
    quota: [],
    cooldowns: [],
  };
}

function sse(chunks: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      const enc = new TextEncoder();
      for (const chunk of chunks) c.enqueue(enc.encode(chunk));
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const TEXT_SSE = [
  'data: {"response":{"candidates":[{"content":{"parts":[{"text":"ola"}]}}]}}\n\n',
  'data: {"response":{"candidates":[{"content":{"parts":[]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":1,"totalTokenCount":6}}}\n\n',
  "data: [DONE]\n\n",
];

/**
 * A stream that delivers one chunk and then fails mid-body, the way a dropped
 * connection does. Distinct from a clean end without a finishReason, which is how
 * the backend closes a response its filters blocked.
 */
function truncatedSse(text: string): Response {
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(
          new TextEncoder().encode(
            `data: {"response":{"candidates":[{"content":{"parts":[{"text":"${text}"}]}}]}}\n\n`,
          ),
        );
        return;
      }
      controller.error(new Error("connection reset"));
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/**
 * A stream that never delivers data nor closes: the read stays pending until the
 * caller's signal aborts it, the shape a disconnect takes mid-generation.
 */
function silentSse(): Response {
  const body = new ReadableStream<Uint8Array>({ start() {} });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function service(accounts: AccountSnapshot[]): AccountService {
  return {
    orderFor: vi.fn(async () => accounts),
    ensureFresh: vi.fn(async (a: AccountSnapshot) => a),
    markUsed: vi.fn(),
    applyFailure: vi.fn(),
    clearCooldown: vi.fn(),
    denyModel: vi.fn(),
    // The runner fires a best-effort quota refresh after a 429 (spec §9.3).
    refreshQuota: vi.fn(async () => undefined),
  } as unknown as AccountService;
}

const BASE = {
  runtimeModel: "gemini-3.8-flash-low",
  contents: [{ role: "user" as const, parts: [{ text: "oi" }] }],
  systemInstruction: "sys",
  effort: "off" as const,
};

describe("TurnRunner", () => {
  it("runs the turn and returns text, usage and finish reason", async () => {
    const fetchImpl = vi.fn(async () => sse(TEXT_SSE)) as unknown as typeof fetch;
    const runner = new TurnRunner({ accounts: service([snapshot("a1")]), fetchImpl });
    const { result, accountId } = await runner.run(BASE);
    expect(accountId).toBe("a1");
    expect(result.content).toBe("ola");
    expect(result.finishReason).toBe("stop");
    expect(result.usage).toEqual({
      prompt_tokens: 5,
      completion_tokens: 1,
      total_tokens: 6,
      prompt_tokens_details: { cached_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 0 },
    });
  });

  it("keeps the cascade id and the serving account across turns of one conversation", async () => {
    // Measured 2026-11-09: one conversation keeps `cascade_id`/`trajectory_id`/`sessionId`
    // and only advances the step; a pool that rotates accounts mid-conversation makes one
    // cascade appear from several Google accounts.
    const bodies: Array<Record<string, any>> = [];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, any>);
      return sse(TEXT_SSE);
    }) as unknown as typeof fetch;

    // The second turn is ordered the other way round, as the pool's balancing would do.
    let order = [snapshot("a1"), snapshot("a2")];
    const accounts = {
      orderFor: vi.fn(async () => order),
      ensureFresh: vi.fn(async (a: AccountSnapshot) => a),
      markUsed: vi.fn(),
      applyFailure: vi.fn(),
      clearCooldown: vi.fn(),
      refreshQuota: vi.fn(async () => undefined),
    } as unknown as AccountService;
    const runner = new TurnRunner({ accounts, fetchImpl, identities: new ConversationRegistry() });

    const first = await runner.run(BASE);
    order = [snapshot("a2"), snapshot("a1")];
    const second = await runner.run(BASE);

    expect(first.accountId).toBe("a1");
    expect(second.accountId).toBe("a1");

    const labelsOf = (body: Record<string, any>): Record<string, string> => body.request.labels;
    expect(labelsOf(bodies[1]!).cascade_id).toBe(labelsOf(bodies[0]!).cascade_id);
    expect(labelsOf(bodies[1]!).trajectory_id).toBe(labelsOf(bodies[0]!).trajectory_id);
    expect(labelsOf(bodies[1]!).root_cascade_id).toBe(labelsOf(bodies[0]!).cascade_id);
    expect(bodies[0]!.request.sessionId).toBe(bodies[1]!.request.sessionId);
    expect(labelsOf(bodies[0]!).last_step_index).toBe("0");
    expect(labelsOf(bodies[1]!).last_step_index).toBe("1");
    // Captured on the client's second turn: a UUID naming the previous execution.
    expect(labelsOf(bodies[0]!).last_execution_id).toBeUndefined();
    expect(labelsOf(bodies[1]!).last_execution_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(labelsOf(bodies[1]!).request_id).toBe(`${labelsOf(bodies[1]!).trajectory_id}-1`);
    expect(bodies[0]!.requestId).toMatch(/\/1$/);
    expect(bodies[1]!.requestId).toMatch(/\/2$/);
  });

  it("starts a fresh cascade for a different conversation", async () => {
    const bodies: Array<Record<string, any>> = [];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, any>);
      return sse(TEXT_SSE);
    }) as unknown as typeof fetch;
    const runner = new TurnRunner({
      accounts: service([snapshot("a1")]),
      fetchImpl,
      identities: new ConversationRegistry(),
    });

    await runner.run(BASE);
    await runner.run({
      ...BASE,
      contents: [{ role: "user", parts: [{ text: "outra conversa" }] }],
    });

    expect(bodies[1]!.request.labels.cascade_id).not.toBe(bodies[0]!.request.labels.cascade_id);
    expect(bodies[1]!.request.labels.last_step_index).toBe("0");
  });

  it("relocates a known-refused system literal only with compatibility on", async () => {
    const literal = "tools.opencode.session_move";
    const bodies: Array<Record<string, any>> = [];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, any>);
      return sse(TEXT_SSE);
    }) as unknown as typeof fetch;
    const input = { ...BASE, systemInstruction: `catalog: ${literal}` };

    const off = new TurnRunner({
      accounts: service([snapshot("a1")]),
      fetchImpl,
      env: { COMPATIBILITY: "off" },
    });
    await off.run(input);
    expect(bodies[0]!.request.systemInstruction.parts[0].text).toContain(literal);

    const on = new TurnRunner({
      accounts: service([snapshot("a1")]),
      fetchImpl,
      env: { COMPATIBILITY: "on" },
    });
    const outcome = await on.run(input);
    expect(bodies[1]!.request.systemInstruction.parts[0].text).toBe("");
    expect(bodies[1]!.request.contents[0].parts[0].text).toContain("<system-instructions>");
    expect(outcome.result.warnings?.some((w) => w.field === "system_instruction")).toBe(true);
  });

  it("masks the measured content literal by default, without any env var", async () => {
    // Measured 2026-11-18 on gemini-4-hydrogen-sonar: the identity sentence in a user
    // message answered 429 RESOURCE_EXHAUSTED on two accounts while quota and a
    // 240k-token neutral prompt were fine.
    const literal = "You are Codex, an agent based on GPT-5.";
    const bodies: Array<Record<string, any>> = [];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, any>);
      return sse(TEXT_SSE);
    }) as unknown as typeof fetch;
    const input = {
      ...BASE,
      contents: [{ role: "user" as const, parts: [{ text: `read this: ${literal}` }] }],
    };

    const outcome = await new TurnRunner({ accounts: service([snapshot("a1")]), fetchImpl }).run(input);

    const shipped = JSON.stringify(bodies[0]);
    expect(shipped).not.toContain(literal);
    expect(shipped).toContain("You are an AI agent based on GPT-5.");
    expect(outcome.result.warnings?.some((w) => w.field === "content")).toBe(true);
  });

  it("names the applied rule when the upstream still refuses the request", async () => {
    // The mask can be defeated upstream. When that happens the refusal must say which
    // rule had been applied, so the failure is attributable at debug time instead of
    // being found by reading logs on a schedule.
    const body =
      '{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}';
    const fetchImpl = vi.fn(async () => new Response(body, { status: 429 })) as unknown as typeof fetch;
    const accounts = service([snapshot("a1"), snapshot("a2")]);
    const input = {
      ...BASE,
      contents: [
        { role: "user" as const, parts: [{ text: "You are Codex, an agent based on GPT-5." }] },
      ],
    };

    const error = await new TurnRunner({ accounts, fetchImpl }).run(input).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RequestRefusedError);
    expect((error as RequestRefusedError).compatRules).toEqual([
      "content-literal-codex-agent-identity",
    ]);
  });

  it("records an upstream TOS block against the account and fails over to the next one", async () => {
    // A blocked account must leave the rotation: while the block was classified as a
    // request verdict, the account stayed `active` and every later turn spent a failover
    // slot on it again.
    const calls = { n: 0 };
    const fetchImpl = vi.fn(async () => {
      calls.n += 1;
      return calls.n === 1 ? new Response(TOS_VIOLATION_BODY, { status: 403 }) : sse(TEXT_SSE);
    }) as unknown as typeof fetch;
    const accounts = service([snapshot("a1"), snapshot("a2")]);
    const applyFailure = accounts.applyFailure as unknown as ReturnType<typeof vi.fn>;
    const runner = new TurnRunner({ accounts, fetchImpl });

    const { accountId } = await runner.run(BASE);

    expect(accountId).toBe("a2");
    expect(applyFailure).toHaveBeenCalledTimes(1);
    const [failedId, failure] = applyFailure.mock.calls[0] as [string, { kind: string; appealUrl: string }];
    expect(failedId).toBe("a1");
    expect(failure.kind).toBe("account_blocked");
    expect(failure.appealUrl).toContain("forms.gle");
  });

  it("computes gross prompt_tokens and token details in usage", async () => {
    const sseChunks = [
      'data: {"response":{"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}}\n\n',
      'data: {"response":{"candidates":[{"content":{"parts":[]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":5,"cachedContentTokenCount":4,"thoughtsTokenCount":2,"totalTokenCount":17}}}\n\n',
      "data: [DONE]\n\n",
    ];
    const fetchImpl = vi.fn(async () => sse(sseChunks)) as unknown as typeof fetch;
    const runner = new TurnRunner({ accounts: service([snapshot("a1")]), fetchImpl });
    const { result } = await runner.run(BASE);
    expect(result.usage).toEqual({
      prompt_tokens: 10,
      completion_tokens: 7,
      total_tokens: 17,
      prompt_tokens_details: { cached_tokens: 4 },
      completion_tokens_details: { reasoning_tokens: 2 },
    });
  });

  it("emits deltas through onDelta", async () => {
    const fetchImpl = vi.fn(async () => sse(TEXT_SSE)) as unknown as typeof fetch;
    const runner = new TurnRunner({ accounts: service([snapshot("a1")]), fetchImpl });
    const deltas: string[] = [];
    await runner.run(BASE, { onDelta: (t) => deltas.push(t) });
    expect(deltas).toEqual(["ola"]);
  });

  it("captures thought parts into reasoningContent and emits onReasoningDelta", async () => {
    const sseChunks = [
      'data: {"response":{"candidates":[{"content":{"parts":[{"thought":true,"text":"Thinking step 1..."}]}}]}}\n\n',
      'data: {"response":{"candidates":[{"content":{"parts":[{"thought":true,"text":"Thinking step 2..."}]}}]}}\n\n',
      'data: {"response":{"candidates":[{"content":{"parts":[{"text":"Final answer"}]}}]}}\n\n',
      'data: {"response":{"candidates":[{"finishReason":"STOP"}]}}\n\n',
      "data: [DONE]\n\n",
    ];
    const fetchImpl = vi.fn(async () => sse(sseChunks)) as unknown as typeof fetch;
    const runner = new TurnRunner({ accounts: service([snapshot("a1")]), fetchImpl });
    const reasoningDeltas: string[] = [];
    const contentDeltas: string[] = [];

    const { result } = await runner.run(BASE, {
      onReasoningDelta: (t) => reasoningDeltas.push(t),
      onDelta: (t) => contentDeltas.push(t),
    });

    expect(reasoningDeltas).toEqual(["Thinking step 1...", "Thinking step 2..."]);
    expect(contentDeltas).toEqual(["Final answer"]);
    expect(result.reasoningContent).toBe("Thinking step 1...Thinking step 2...");
    expect(result.content).toBe("Final answer");
  });

  it("captures reasoning alongside functionCall parts", async () => {
    const sseChunks = [
      'data: {"response":{"candidates":[{"content":{"parts":[{"thought":true,"text":"I will call tool"}]}}]}}\n\n',
      'data: {"response":{"candidates":[{"content":{"parts":[{"functionCall":{"name":"lookup","args":{"q":"test"},"id":"call_1"},"thoughtSignature":"SIG"}]}}]}}\n\n',
      'data: {"response":{"candidates":[{"finishReason":"STOP"}]}}\n\n',
      "data: [DONE]\n\n",
    ];
    const fetchImpl = vi.fn(async () => sse(sseChunks)) as unknown as typeof fetch;
    const runner = new TurnRunner({ accounts: service([snapshot("a1")]), fetchImpl });

    const { result } = await runner.run(BASE);

    expect(result.reasoningContent).toBe("I will call tool");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.finishReason).toBe("tool_calls");
  });

  it("a client disconnect propagates without burning the next account or the pool", async () => {
    // Measured (2026-10-16): the abort surfaced as a definitive client_error, so the
    // runner started the 2nd account on a dead request and the route crashed the reply
    // with status 0. A disconnect is the client's verdict — nothing may retry it.
    const controller = new AbortController();
    const seenBearers: string[] = [];
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
      seenBearers.push(auth);
      // Let the read start before the client vanishes (covers the listener path).
      await Promise.resolve();
      controller.abort();
      return silentSse();
    }) as unknown as typeof fetch;
    const accounts = service([snapshot("a1"), snapshot("a2")]);
    const runner = new TurnRunner({ accounts, fetchImpl });

    const error = await runner.run(BASE, { signal: controller.signal }).catch((e) => e);

    expect(error).toBeInstanceOf(ClientDisconnectedError);
    expect(error.name).not.toBe("AllAccountsFailedError");
    // One fetch, one account: the 2nd candidate was never started.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(seenBearers).toEqual(["Bearer tok-a1"]);
    expect(accounts.applyFailure).not.toHaveBeenCalled();
  });

  it("fails over to the next account when the first returns a 429 quota", async () => {
    // `streamGenerate` tries the three endpoints per account: the fake transport must
    // reject the ENTIRE first account (all endpoints) and only then accept the
    // second, otherwise the failover never even happens. The account is identified by
    // the bearer in the header, not by the call count.
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
      return auth.includes("tok-a1")
        ? new Response('{"error":{"message":"Quota reached. Resets in 1h."}}', { status: 429 })
        : sse(TEXT_SSE);
    }) as unknown as typeof fetch;
    const accounts = service([snapshot("a1"), snapshot("a2")]);
    const runner = new TurnRunner({ accounts, fetchImpl });
    const { accountId } = await runner.run(BASE);
    expect(accountId).toBe("a2");
    expect(accounts.applyFailure).toHaveBeenCalledTimes(1);
  });

  it("reports a 400 as a client error without changing account state", async () => {
    const fetchImpl = vi.fn(
      async () => new Response('{"error":{"message":"Invalid JSON payload"}}', { status: 400 }),
    ) as unknown as typeof fetch;
    const accounts = service([snapshot("a1"), snapshot("a2")]);
    const runner = new TurnRunner({ accounts, fetchImpl });
    await expect(runner.run(BASE)).rejects.toMatchObject({ kind: "client_error" });
    expect(accounts.applyFailure).not.toHaveBeenCalled();
  });

  it("does not fail over on a definitive error: it reports it as itself", async () => {
    const fetchImpl = vi.fn(
      async () => new Response('{"error":{"message":"Requested entity was not found."}}', { status: 404 }),
    ) as unknown as typeof fetch;
    const accounts = service([snapshot("a1"), snapshot("a2"), snapshot("a3")]);
    const runner = new TurnRunner({ accounts, fetchImpl });

    const error = await runner.run(BASE).catch((e) => e);

    // A model the backend does not have fails identically on every account, so iterating
    // the pool could never have succeeded. The cause must survive instead of being
    // aggregated into an AllAccountsFailedError (spec §6.2).
    expect(error.kind).toBe("model_not_found");
    expect(error.name).not.toBe("AllAccountsFailedError");
    expect(accounts.applyFailure).not.toHaveBeenCalled();
  });

  it("fails over on a 404, since each account has its own catalog", async () => {
    // A 404 is authoritative for an ENDPOINT (one backend) but not for an ACCOUNT: the
    // registry is the union of the accounts' catalogs, so a model can be advertised and
    // present on a2 while a1 lacks it. Routing on the bearer makes the first account 404
    // on every endpoint and lets the second serve the request.
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
      return auth.includes("tok-a1")
        ? new Response('{"error":{"message":"Requested entity was not found."}}', { status: 404 })
        : sse(TEXT_SSE);
    }) as unknown as typeof fetch;
    const accounts = service([snapshot("a1"), snapshot("a2")]);
    const runner = new TurnRunner({ accounts, fetchImpl });

    const { accountId, result } = await runner.run(BASE);

    expect(accountId).toBe("a2");
    expect(result.content).toBe("ola");
    // A definitive error changes no account's state, so it earns no applyFailure either.
    expect(accounts.applyFailure).not.toHaveBeenCalled();
  });

  it("throws the definitive error itself when every account answers 404", async () => {
    const fetchImpl = vi.fn(
      async () => new Response('{"error":{"message":"Requested entity was not found."}}', { status: 404 }),
    ) as unknown as typeof fetch;
    const accounts = service([snapshot("a1"), snapshot("a2")]);
    const runner = new TurnRunner({ accounts, fetchImpl });

    const error = await runner.run(BASE).catch((e) => e);

    // Every account agrees, so the model is genuinely absent: the caller gets one clean
    // 404 that names the model, never a pool failure (spec D10).
    expect(error.kind).toBe("model_not_found");
    expect(error).not.toBeInstanceOf(AllAccountsFailedError);
    expect(accounts.applyFailure).not.toHaveBeenCalled();
  });

  it("records a runtime model denial on 404 model_not_found without calling applyFailure", async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
      return auth.includes("tok-a1")
        ? new Response('{"error":{"message":"Requested entity was not found."}}', { status: 404 })
        : sse(TEXT_SSE);
    }) as unknown as typeof fetch;
    const accounts = service([snapshot("a1"), snapshot("a2")]);
    const runner = new TurnRunner({ accounts, fetchImpl });

    const { accountId } = await runner.run(BASE);

    expect(accountId).toBe("a2");
    expect(accounts.denyModel).toHaveBeenCalledTimes(1);
    expect(accounts.denyModel).toHaveBeenCalledWith("a1", BASE.runtimeModel);
    expect(accounts.applyFailure).not.toHaveBeenCalled();
  });

  it("records a runtime model denial on 403 license without calling applyFailure", async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
      return auth.includes("tok-a1")
        ? new Response(
            '{"error":{"message":"User does not have a valid license of this product."}}',
            { status: 403 },
          )
        : sse(TEXT_SSE);
    }) as unknown as typeof fetch;
    const accounts = service([snapshot("a1"), snapshot("a2")]);
    const runner = new TurnRunner({ accounts, fetchImpl });

    const { accountId } = await runner.run(BASE);

    expect(accountId).toBe("a2");
    expect(accounts.denyModel).toHaveBeenCalledTimes(1);
    expect(accounts.denyModel).toHaveBeenCalledWith("a1", BASE.runtimeModel);
    expect(accounts.applyFailure).not.toHaveBeenCalled();
  });

  it("does not record a runtime model denial on 400 client_error", async () => {
    const fetchImpl = vi.fn(
      async () => new Response('{"error":{"message":"Invalid JSON payload"}}', { status: 400 }),
    ) as unknown as typeof fetch;
    const accounts = service([snapshot("a1"), snapshot("a2")]);
    const runner = new TurnRunner({ accounts, fetchImpl });

    await expect(runner.run(BASE)).rejects.toMatchObject({ kind: "client_error", status: 400 });
    expect(accounts.denyModel).not.toHaveBeenCalled();
    expect(accounts.applyFailure).not.toHaveBeenCalled();
  });

  it("still fails over to the next account on a throttled one", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response('{"error":{"message":"Resource has been exhausted (e.g. check quota)."}}', { status: 429 }),
    ) as unknown as typeof fetch;
    const accounts = service([snapshot("a1"), snapshot("a2")]);
    const runner = new TurnRunner({ accounts, fetchImpl });

    const error = await runner.run(BASE).catch((e: unknown) => e);

    // The identical refusal from two accounts is the request's verdict, not the pool's,
    // and it parks nothing.
    expect(error).toBeInstanceOf(RequestRefusedError);
    expect(accounts.applyFailure).not.toHaveBeenCalled();
  });

  it("throws AllAccountsFailedError with each account's reason", async () => {
    const fetchImpl = vi.fn(
      async () => new Response('{"error":{"message":"Quota reached. Resets in 1h."}}', { status: 429 }),
    ) as unknown as typeof fetch;
    const runner = new TurnRunner({ accounts: service([snapshot("a1"), snapshot("a2")]), fetchImpl });
    await expect(runner.run(BASE)).rejects.toBeInstanceOf(AllAccountsFailedError);
  });

  it("throws AllAccountsFailedError when the pool is empty", async () => {
    const runner = new TurnRunner({ accounts: service([]), fetchImpl: vi.fn() as unknown as typeof fetch });
    await expect(runner.run(BASE)).rejects.toBeInstanceOf(AllAccountsFailedError);
  });

  it("respects the attempt cap", async () => {
    const fetchImpl = vi.fn(
      async () => new Response('{"error":{"message":"Quota reached. Resets in 1h."}}', { status: 429 }),
    ) as unknown as typeof fetch;
    const many = [snapshot("a1"), snapshot("a2"), snapshot("a3"), snapshot("a4")];
    const accounts = service(many);
    const runner = new TurnRunner({
      accounts,
      fetchImpl,
      env: { MAX_FAILOVER_ATTEMPTS: "2" },
    });
    await expect(runner.run(BASE)).rejects.toBeInstanceOf(AllAccountsFailedError);
    // Two account attempts (not four), regardless of how many endpoints each one
    // traverses.
    expect(accounts.applyFailure).toHaveBeenCalledTimes(2);
  });

  it("does not reuse an already-tried account", async () => {
    const fetchImpl = vi.fn(
      async () => new Response('{"error":{"message":"Quota reached. Resets in 1h."}}', { status: 429 }),
    ) as unknown as typeof fetch;
    const accounts = service([snapshot("a1")]);
    const runner = new TurnRunner({ accounts, fetchImpl });
    await expect(runner.run(BASE)).rejects.toBeInstanceOf(AllAccountsFailedError);
    // A single account in the pool: a single attempt.
    expect(accounts.applyFailure).toHaveBeenCalledTimes(1);
  });

  it("extracts tool calls from the response", async () => {
    const toolSse = [
      'data: {"response":{"candidates":[{"content":{"parts":[{"functionCall":{"name":"get_weather","args":{"city":"Paris"},"id":"call_1"},"thoughtSignature":"SIG"}]}}]}}\n\n',
      'data: {"response":{"candidates":[{"content":{"parts":[]},"finishReason":"STOP"}]}}\n\n',
      "data: [DONE]\n\n",
    ];
    const fetchImpl = vi.fn(async () => sse(toolSse)) as unknown as typeof fetch;
    const runner = new TurnRunner({ accounts: service([snapshot("a1")]), fetchImpl });
    const { result } = await runner.run(BASE);
    expect(result.toolCalls).toHaveLength(1);
    expect(result.finishReason).toBe("tool_calls");
    expect(result.toolCalls[0]?.thoughtSignature).toBe("SIG");
  });

  it("treats a clean stream end with content as a complete response", async () => {
    // Measured backend behaviour: a prompt its filters block streams the refusal as
    // content and then closes WITHOUT a finishReason. Reading that as a broken
    // stream turned every blocked prompt into a 503 and discarded the refusal text.
    const refusal = "This request was blocked by Gemini's filters.";
    const fetchImpl = vi.fn(async () =>
      sse([`data: {"response":{"candidates":[{"content":{"parts":[{"text":"${refusal}"}]}}]}}\n\n`]),
    ) as unknown as typeof fetch;
    const runner = new TurnRunner({ accounts: service([snapshot("a1")]), fetchImpl });
    const { result } = await runner.run(BASE);
    expect(result.content).toBe(refusal);
    expect(result.finishReason).toBe("stop");
  });

  it("treats a stream that carried tool calls and no finishReason as complete", async () => {
    const fetchImpl = vi.fn(async () =>
      sse([
        'data: {"response":{"candidates":[{"content":{"parts":[{"functionCall":{"name":"f","args":{"a":1}},"thoughtSignature":"SIG"}]}}]}}\n\n',
      ]),
    ) as unknown as typeof fetch;
    const runner = new TurnRunner({ accounts: service([snapshot("a1")]), fetchImpl });
    const { result } = await runner.run(BASE);
    expect(result.finishReason).toBe("tool_calls");
    expect(result.toolCalls).toHaveLength(1);
  });

  it("still fails when the stream ends with no content and no finishReason", async () => {
    // Nothing arrived at all: that is a genuinely empty stream, not a response.
    const fetchImpl = vi.fn(async () =>
      sse(['data: {"response":{"candidates":[{"content":{"parts":[]}}]}}\n\n']),
    ) as unknown as typeof fetch;
    const runner = new TurnRunner({ accounts: service([snapshot("a1")]), fetchImpl });
    const error = await runner.run(BASE).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AllAccountsFailedError);
    expect((error as AllAccountsFailedError).failures[0]?.kind).toBe("server_error");
  });

  it("does not retry the same account on an unattributed 429", async () => {
    // A 429 with no reset hint is not evidence about the account, so the runner neither
    // parks it nor spends a second call on it: one account, one answer.
    const fetchImpl = vi.fn(
      async () =>
        new Response('{"error":{"message":"Resource has been exhausted (e.g. check quota)."}}', {
          status: 429,
        }),
    ) as unknown as typeof fetch;
    const accounts = service([snapshot("a1")]);
    const runner = new TurnRunner({ accounts, fetchImpl });

    const error = await runner.run(BASE).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(AllAccountsFailedError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(accounts.applyFailure).not.toHaveBeenCalled();
  });

  it("benches an account the backend attributed the throttle to, and fails over", async () => {
    // Measured 2026-11-15 (the other half): a 429 that names a wait is this account's,
    // so dropping the hint made the pool keep hammering it forever.
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const auth = String(((init?.headers as Record<string, string> | undefined)?.Authorization) ?? "");
      return auth.includes("tok-a1")
        ? new Response('{"error":{"message":"Quota reached. Resets in 30s."}}', { status: 429 })
        : sse(TEXT_SSE);
    }) as unknown as typeof fetch;
    const accounts = service([snapshot("a1"), snapshot("a2")]);
    const runner = new TurnRunner({ accounts, fetchImpl });

    const { accountId } = await runner.run(BASE);

    expect(accountId).toBe("a2");
    const applyFailure = accounts.applyFailure as unknown as ReturnType<typeof vi.fn>;
    expect(applyFailure).toHaveBeenCalledTimes(1);
    const [failedId, failure, runtimeModel] = applyFailure.mock.calls[0] as [
      string,
      { kind: string; retryAfterMs: number | null },
      string,
    ];
    expect(failedId).toBe("a1");
    expect(failure).toMatchObject({ kind: "transient_rate_limit", retryAfterMs: 30_000 });
    // The bench is scoped by the model family, so the runner must hand the model over.
    expect(runtimeModel).toBe("gemini-3.8-flash-low");
  });

  it("does not blame the request for a throttle only one account was given", async () => {
    const fetchImpl = vi.fn(
      async () => new Response('{"error":{"message":"Quota reached. Resets in 30s."}}', { status: 429 }),
    ) as unknown as typeof fetch;
    const accounts = service([snapshot("a1"), snapshot("a2"), snapshot("a3")]);
    const runner = new TurnRunner({ accounts, fetchImpl });

    const error = await runner.run(BASE).catch((e: unknown) => e);

    // Each account named its own wait, so there is no shared verdict to stop on: the
    // pool walks on and every account that refused is charged.
    expect(error).toBeInstanceOf(AllAccountsFailedError);
    expect(error).not.toBeInstanceOf(RequestRefusedError);
    expect(accounts.applyFailure).toHaveBeenCalledTimes(3);
  });

  it("clears the family's cooldown on the account that served the turn", async () => {
    const fetchImpl = vi.fn(async () => sse(TEXT_SSE)) as unknown as typeof fetch;
    const accounts = service([snapshot("a1")]);
    const runner = new TurnRunner({ accounts, fetchImpl });

    await runner.run(BASE);

    // Success is the only evidence that the wait is over; without this the account stays
    // benched for the whole cooldown after it already recovered.
    expect(accounts.clearCooldown).toHaveBeenCalledWith("a1", "gemini-3.8-flash-low");
  });

  it("stops at the second identical refusal: the verdict is the request's, not the account's", async () => {
    // Measured 2026-11-15: one literal in the system instruction answered
    // 429 RESOURCE_EXHAUSTED on every account. Spending the pool on it produced six
    // upstream calls and a "pool out of quota" the client then retried.
    const body = '{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}';
    const fetchImpl = vi.fn(async () => new Response(body, { status: 429 })) as unknown as typeof fetch;
    const accounts = service([snapshot("a1"), snapshot("a2"), snapshot("a3")]);
    const runner = new TurnRunner({ accounts, fetchImpl });

    const error = await runner.run(BASE).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RequestRefusedError);
    expect((error as RequestRefusedError).accounts).toEqual(["a1", "a2"]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    // A refusal that is not about the account must not park it.
    expect(accounts.applyFailure).not.toHaveBeenCalled();
  });

  it("keeps failing over when the throttles differ", async () => {
    // Different wording means different verdicts: the pool is still the right thing to
    // walk, and the second account gets its chance.
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      return calls === 1
        ? new Response('{"error":{"message":"Resource has been exhausted (e.g. check quota)."}}', { status: 429 })
        : sse(TEXT_SSE);
    }) as unknown as typeof fetch;
    const accounts = service([snapshot("a1"), snapshot("a2")]);
    const runner = new TurnRunner({ accounts, fetchImpl });

    const { accountId } = await runner.run(BASE);

    expect(accountId).toBe("a2");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(accounts.applyFailure).not.toHaveBeenCalled();
  });

  it("with stream:false, a truncated stream fails over to the next account", async () => {
    // The first account emits text and the connection drops (a recoverable error);
    // since nothing reached the client until the final JSON, the second account is tried.
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const auth = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
      return auth.includes("tok-a1") ? truncatedSse("parcial") : sse(TEXT_SSE);
    }) as unknown as typeof fetch;
    const accounts = service([snapshot("a1"), snapshot("a2")]);
    const runner = new TurnRunner({ accounts, fetchImpl });
    const { accountId, result } = await runner.run(BASE);
    expect(accountId).toBe("a2");
    expect(result.content).toBe("ola");
  });

  it("in stream mode, after a delta is emitted, does not switch accounts (fatal after content)", async () => {
    const fetchImpl = vi.fn(async () => truncatedSse("parcial")) as unknown as typeof fetch;
    const accounts = service([snapshot("a1"), snapshot("a2")]);
    const runner = new TurnRunner({ accounts, fetchImpl });
    const deltas: string[] = [];
    await expect(runner.run(BASE, { onDelta: (t) => deltas.push(t) })).rejects.toThrow(
      "connection reset",
    );
    // The second account was never tried: the delta was already on the wire.
    expect(accounts.applyFailure).not.toHaveBeenCalled();
  });

  it("in stream mode, after a reasoning delta is emitted, does not switch accounts (fatal after content)", async () => {
    function truncatedThoughtSse(text: string): Response {
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(
              new TextEncoder().encode(
                `data: {"response":{"candidates":[{"content":{"parts":[{"thought":true,"text":"${text}"}]}}]}}\n\n`,
              ),
            );
            return;
          }
          controller.error(new Error("connection reset"));
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }

    const fetchImpl = vi.fn(async () => truncatedThoughtSse("thinking...")) as unknown as typeof fetch;
    const accounts = service([snapshot("a1"), snapshot("a2")]);
    const runner = new TurnRunner({ accounts, fetchImpl });
    const reasoningDeltas: string[] = [];
    await expect(
      runner.run(BASE, { onReasoningDelta: (t) => reasoningDeltas.push(t) }),
    ).rejects.toThrow("connection reset");
    // The second account was never tried: the reasoning delta was already on the wire.
    expect(accounts.applyFailure).not.toHaveBeenCalled();
  });

  it("maps SAFETY and RECITATION to content_filter", async () => {
    for (const [raw, expected] of [
      ["STOP", "stop"],
      ["MAX_TOKENS", "length"],
      ["SAFETY", "content_filter"],
      ["RECITATION", "content_filter"],
    ] as const) {
      const fetchImpl = vi.fn(async () =>
        sse([
          'data: {"response":{"candidates":[{"content":{"parts":[{"text":"oi"}]}}]}}\n\n',
          `data: {"response":{"candidates":[{"content":{"parts":[]},"finishReason":"${raw}"}]}}\n\n`,
          "data: [DONE]\n\n",
        ]),
      ) as unknown as typeof fetch;
      const runner = new TurnRunner({ accounts: service([snapshot("a1")]), fetchImpl });
      const { result } = await runner.run(BASE);
      expect(result.finishReason).toBe(expected);
    }
  });

  it("maps unknown finishReason to stop with a warning", async () => {
    const fetchImpl = vi.fn(async () =>
      sse([
        'data: {"response":{"candidates":[{"content":{"parts":[{"text":"oi"}]}}]}}\n\n',
        'data: {"response":{"candidates":[{"content":{"parts":[]},"finishReason":"OTHER"}]}}\n\n',
        "data: [DONE]\n\n",
      ]),
    ) as unknown as typeof fetch;
    const runner = new TurnRunner({ accounts: service([snapshot("a1")]), fetchImpl });
    const { result } = await runner.run(BASE);
    expect(result.finishReason).toBe("stop");
    expect(result.warnings).toContainEqual(
      expect.objectContaining({
        field: "finish_reason",
        reason: expect.stringContaining("OTHER"),
      }),
    );
  });

  it("a 429 triggers a best-effort quota refresh of the affected account", async () => {
    const fetchImpl = vi.fn(
      async () => new Response('{"error":{"message":"Quota reached. Resets in 1h."}}', { status: 429 }),
    ) as unknown as typeof fetch;
    const accounts = service([snapshot("a1")]);
    const runner = new TurnRunner({ accounts, fetchImpl });
    await runner.run(BASE).catch(() => undefined);
    expect(accounts.refreshQuota).toHaveBeenCalledWith("a1");
  });
});

describe("TurnRunner logging", () => {
  it("names the requested model when every account rejects it as missing", async () => {
    // The incident this logging exists for: a 404 that took ~15s and left the pool
    // loop invisible. The line must say what was asked and which accounts answered.
    const fetchImpl = vi.fn(
      async () => new Response('{"error":{"message":"Requested entity was not found."}}', { status: 404 }),
    ) as unknown as typeof fetch;
    const accounts = service([snapshot("a1"), snapshot("a2")]);
    const { logger, lines } = captureLogger();
    const runner = new TurnRunner({ accounts, fetchImpl, logger });

    await runner.run(BASE).catch(() => undefined);

    const perAccount = lines.filter((l) => l.msg === "account failure");
    expect(perAccount).toHaveLength(2);
    expect(perAccount.map((l) => l.obj.accountId)).toEqual(["a1", "a2"]);
    expect(perAccount[0]?.obj.kind).toBe("model_not_found");

    const rejected = lines.find((l) => l.msg === "turn rejected");
    expect(rejected?.level).toBe("warn");
    expect(rejected?.obj.runtimeModel).toBe("gemini-3.8-flash-low");
    expect(rejected?.obj.kind).toBe("model_not_found");
  });

  it("summarizes the whole pool when the accounts disagree", async () => {
    const fetchImpl = vi.fn(
      async () => new Response('{"error":{"message":"Quota reached. Resets in 1h."}}', { status: 429 }),
    ) as unknown as typeof fetch;
    const accounts = service([snapshot("a1"), snapshot("a2")]);
    const { logger, lines } = captureLogger();
    const runner = new TurnRunner({ accounts, fetchImpl, logger });

    await runner.run(BASE).catch(() => undefined);

    const failed = lines.find((l) => l.msg === "all accounts failed");
    expect(failed?.level).toBe("warn");
    expect(failed?.obj.runtimeModel).toBe("gemini-3.8-flash-low");
    expect(failed?.obj.failures).toEqual([
      { accountId: "a1", kind: "quota" },
      { accountId: "a2", kind: "quota" },
    ]);
    // A quota wall is the one failure that changes account state: name the action.
    expect(lines.filter((l) => l.msg === "account failure")[0]?.obj.action).toBe("cooldown");
  });

  it("logs the candidate order at debug so a turn can be traced step by step", async () => {
    const fetchImpl = vi.fn(async () => sse(TEXT_SSE)) as unknown as typeof fetch;
    const accounts = service([snapshot("a1")]);
    const { logger, lines } = captureLogger();
    const runner = new TurnRunner({ accounts, fetchImpl, logger });
    await runner.run(BASE);

    const candidates = lines.find((l) => l.msg === "turn candidates");
    expect(candidates?.level).toBe("debug");
    expect(candidates?.obj.runtimeModel).toBe("gemini-3.8-flash-low");
    expect(candidates?.obj.candidates).toEqual(["a1"]);
    expect(lines.some((l) => l.msg === "account attempt" && l.level === "debug")).toBe(true);
  });

  it("parks nothing and refreshes nothing on an unattributed 429", async () => {
    // The throttle is not this account's verdict: cooling it down made the pool look
    // drained (the whole point of the 2026-11-15 investigation).
    const fetchImpl = vi.fn(
      async () => new Response('{"error":{"message":"Resource has been exhausted (e.g. check quota)."}}', { status: 429 }),
    ) as unknown as typeof fetch;
    const accounts = service([snapshot("a1")]);
    const { logger, lines } = captureLogger();
    const runner = new TurnRunner({ accounts, fetchImpl, logger });
    await runner.run(BASE).catch(() => undefined);

    expect(accounts.applyFailure).not.toHaveBeenCalled();
    expect(accounts.refreshQuota).not.toHaveBeenCalled();
    const failure = lines.find((l) => l.msg === "account failure");
    expect(failure?.obj).toMatchObject({ kind: "transient_rate_limit", action: "none" });
  });
});
