import { describe, expect, it, vi } from "vitest";
import { UpstreamError } from "../src/lib/antigravity/errors.js";
import { AllAccountsFailedError } from "../src/lib/chat/turn.js";
import { ImageService } from "../src/lib/images/service.js";

describe("ImageService", () => {
  it("executes image generation against upstream and extracts inlineData base64", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        response: {
          candidates: [
            {
              content: {
                parts: [
                  { inlineData: { mimeType: "image/jpeg", data: "fake-base64-image-bytes" } },
                ],
              },
            },
          ],
        },
      }),
    });

    const mockAccountService = {
      orderFor: vi.fn().mockResolvedValue([{ id: "acc-1", email: "user@test.com", priority: 1 }]),
      ensureFresh: vi.fn().mockResolvedValue({
        id: "acc-1",
        accessToken: "test-token",
        projectId: "aicode-consumers",
      }),
      markUsed: vi.fn(),
      applyFailure: vi.fn(),
    };

    const service = new ImageService({
      accountService: mockAccountService as any,
      fetchImpl: mockFetch as any,
    });

    const result = await service.generate("A futuristic car", { size: "1024x1024" });
    expect(result).toHaveLength(1);
    expect(result[0]?.b64Json).toBe("fake-base64-image-bytes");
    expect(result[0]?.revisedPrompt).toBe("A futuristic car");
    expect(mockAccountService.markUsed).toHaveBeenCalledWith("acc-1");

    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/v1internal:generateContent");
    const sentBody = JSON.parse(init.body as string);
    expect(sentBody.model).toBe("gemini-3.1-flash-image");
    expect(sentBody.requestType).toBe("image_gen");
    expect(sentBody.project).toBe("aicode-consumers");
    expect(sentBody.request.generationConfig.imageConfig.aspectRatio).toBe("1:1");
    expect(sentBody.request.contents[0].parts[0].text).toBe("A futuristic car");
  });

  it("fails over to next account on upstream 429", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 429, text: async () => "Quota exceeded" })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          response: {
            candidates: [
              { content: { parts: [{ inlineData: { mimeType: "image/jpeg", data: "acc2-image" } }] } },
            ],
          },
        }),
      });

    const mockAccountService = {
      orderFor: vi.fn().mockResolvedValue([
        { id: "acc-1", email: "user1@test.com" },
        { id: "acc-2", email: "user2@test.com" },
      ]),
      ensureFresh: vi.fn().mockImplementation((acc) => ({
        id: acc.id,
        accessToken: `token-${acc.id}`,
        projectId: "aicode-consumers",
      })),
      markCooldown: vi.fn(),
      markUsed: vi.fn(),
      applyFailure: vi.fn(),
    };

    const service = new ImageService({
      accountService: mockAccountService as any,
      fetchImpl: mockFetch as any,
    });

    const result = await service.generate("A mountain", {});
    expect(result[0]?.b64Json).toBe("acc2-image");
    // The model travels with the verdict: the bench belongs to the `gemini-` family, not
    // to the whole account.
    expect(mockAccountService.applyFailure).toHaveBeenCalledWith(
      "acc-1",
      expect.any(UpstreamError),
      "gemini-3.1-flash-image",
    );
    expect(mockAccountService.markUsed).toHaveBeenCalledWith("acc-2");
  });

  it("fails over to next account on upstream 5xx", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 500, text: async () => "Internal server error" })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          response: {
            candidates: [
              { content: { parts: [{ inlineData: { mimeType: "image/jpeg", data: "recovered-5xx-image" } }] } },
            ],
          },
        }),
      });

    const mockAccountService = {
      orderFor: vi.fn().mockResolvedValue([
        { id: "acc-1", email: "user1@test.com" },
        { id: "acc-2", email: "user2@test.com" },
      ]),
      ensureFresh: vi.fn().mockImplementation((acc) => ({
        id: acc.id,
        accessToken: `token-${acc.id}`,
        projectId: "aicode-consumers",
      })),
      markUsed: vi.fn(),
      applyFailure: vi.fn(),
    };

    const service = new ImageService({
      accountService: mockAccountService as any,
      fetchImpl: mockFetch as any,
    });

    const result = await service.generate("A valley", {});
    expect(result[0]?.b64Json).toBe("recovered-5xx-image");
    // A `5xx` describes the channel, not the credential: it fails over and benches nothing.
    // Cooling on it took accounts out of the pool for an outage that was not theirs.
    expect(mockAccountService.applyFailure).not.toHaveBeenCalled();
    expect(mockAccountService.markUsed).toHaveBeenCalledWith("acc-2");
  });

  it("throws UpstreamError client_error 400 on promptFeedback blockReason safety violation", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        response: {
          promptFeedback: {
            blockReason: "SAFETY",
          },
          candidates: [],
        },
      }),
    });

    const mockAccountService = {
      orderFor: vi.fn().mockResolvedValue([{ id: "acc-1", email: "user@test.com" }]),
      ensureFresh: vi.fn().mockResolvedValue({
        id: "acc-1",
        accessToken: "test-token",
        projectId: "aicode-consumers",
      }),
      applyFailure: vi.fn(),
    };

    const service = new ImageService({
      accountService: mockAccountService as any,
      fetchImpl: mockFetch as any,
    });

    await expect(service.generate("unsafe prompt")).rejects.toThrowError(
      expect.objectContaining({
        kind: "client_error",
        status: 400,
        message: "Safety violation",
      }),
    );
    // Safety violation is a prompt/client error, not an account failure
    expect(mockAccountService.applyFailure).not.toHaveBeenCalled();
  });

  it("throws UpstreamError client_error 400 on candidate finishReason SAFETY", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        response: {
          candidates: [
            {
              finishReason: "SAFETY",
              content: { parts: [] },
            },
          ],
        },
      }),
    });

    const mockAccountService = {
      orderFor: vi.fn().mockResolvedValue([{ id: "acc-1", email: "user@test.com" }]),
      ensureFresh: vi.fn().mockResolvedValue({
        id: "acc-1",
        accessToken: "test-token",
        projectId: "aicode-consumers",
      }),
      applyFailure: vi.fn(),
    };

    const service = new ImageService({
      accountService: mockAccountService as any,
      fetchImpl: mockFetch as any,
    });

    await expect(service.generate("another unsafe prompt")).rejects.toThrowError(
      expect.objectContaining({
        kind: "client_error",
        status: 400,
        message: "Safety violation",
      }),
    );
    expect(mockAccountService.applyFailure).not.toHaveBeenCalled();
  });

  it("handles n > 1 by performing sequential calls up to n", async () => {
    let callCount = 0;
    const mockFetch = vi.fn().mockImplementation(async () => {
      callCount++;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          response: {
            candidates: [
              {
                content: {
                  parts: [
                    { inlineData: { mimeType: "image/jpeg", data: `image-b64-number-${callCount}` } },
                  ],
                },
              },
            ],
          },
        }),
      };
    });

    const mockAccountService = {
      orderFor: vi.fn().mockResolvedValue([{ id: "acc-1", email: "user@test.com" }]),
      ensureFresh: vi.fn().mockResolvedValue({
        id: "acc-1",
        accessToken: "test-token",
        projectId: "aicode-consumers",
      }),
      markUsed: vi.fn(),
    };

    const service = new ImageService({
      accountService: mockAccountService as any,
      fetchImpl: mockFetch as any,
    });

    const result = await service.generate("A pair of cats", { n: 2 });
    expect(result).toHaveLength(2);
    expect(result[0]?.b64Json).toBe("image-b64-number-1");
    expect(result[1]?.b64Json).toBe("image-b64-number-2");
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("translates aspect ratio according to requested size", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        response: {
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType: "image/jpeg", data: "landscape-image" } }],
              },
            },
          ],
        },
      }),
    });

    const mockAccountService = {
      orderFor: vi.fn().mockResolvedValue([{ id: "acc-1", email: "user@test.com" }]),
      ensureFresh: vi.fn().mockResolvedValue({
        id: "acc-1",
        accessToken: "test-token",
        projectId: "aicode-consumers",
      }),
      markUsed: vi.fn(),
    };

    const service = new ImageService({
      accountService: mockAccountService as any,
      fetchImpl: mockFetch as any,
    });

    await service.generate("Wide scenery", { size: "1792x1024" });
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    const envelope = JSON.parse(init.body as string);
    expect(envelope.request.generationConfig.imageConfig.aspectRatio).toBe("16:9");
  });

  it("throws AllAccountsFailedError when account pool is empty", async () => {
    const mockAccountService = {
      orderFor: vi.fn().mockResolvedValue([]),
    };

    const service = new ImageService({
      accountService: mockAccountService as any,
      fetchImpl: vi.fn() as any,
    });

    await expect(service.generate("empty pool test")).rejects.toBeInstanceOf(AllAccountsFailedError);
  });

  it("does not bench an account for a throttle the backend did not attribute", async () => {
    // The same body answers for every account (measured 2026-11-15), so the verdict is the
    // request's: no cooldown, and the request still moves to the next account.
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        text: async () => '{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota)."}}',
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          response: {
            candidates: [
              { content: { parts: [{ inlineData: { mimeType: "image/jpeg", data: "second-account" } }] } },
            ],
          },
        }),
      });

    const mockAccountService = {
      orderFor: vi.fn().mockResolvedValue([
        { id: "acc-1", email: "user1@test.com" },
        { id: "acc-2", email: "user2@test.com" },
      ]),
      ensureFresh: vi.fn().mockImplementation((acc) => ({
        id: acc.id,
        accessToken: `token-${acc.id}`,
        projectId: "aicode-consumers",
      })),
      markUsed: vi.fn(),
      applyFailure: vi.fn(),
      clearCooldown: vi.fn(),
    };

    const service = new ImageService({
      accountService: mockAccountService as any,
      fetchImpl: mockFetch as any,
    });

    const result = await service.generate("A lighthouse", {});
    expect(result[0]?.b64Json).toBe("second-account");
    expect(mockAccountService.applyFailure).not.toHaveBeenCalled();
  });

  it("clears the family's cooldown when an image is served", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        response: {
          candidates: [
            { content: { parts: [{ inlineData: { mimeType: "image/jpeg", data: "served" } }] } },
          ],
        },
      }),
    });

    const mockAccountService = {
      orderFor: vi.fn().mockResolvedValue([{ id: "acc-1", email: "user@test.com" }]),
      ensureFresh: vi.fn().mockResolvedValue({
        id: "acc-1",
        accessToken: "token-acc-1",
        projectId: "aicode-consumers",
      }),
      markUsed: vi.fn(),
      applyFailure: vi.fn(),
      clearCooldown: vi.fn(),
    };

    const service = new ImageService({
      accountService: mockAccountService as any,
      fetchImpl: mockFetch as any,
    });

    await service.generate("A bridge", {});
    expect(mockAccountService.clearCooldown).toHaveBeenCalledWith("acc-1", "gemini-3.1-flash-image");
  });

  it("throws AllAccountsFailedError when all accounts in pool fail", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 429, text: async () => "Quota exceeded" })
      .mockResolvedValueOnce({ ok: false, status: 503, text: async () => "Service unavailable" });

    const mockAccountService = {
      orderFor: vi.fn().mockResolvedValue([
        { id: "acc-1", email: "user1@test.com" },
        { id: "acc-2", email: "user2@test.com" },
      ]),
      ensureFresh: vi.fn().mockImplementation((acc) => ({
        id: acc.id,
        accessToken: `token-${acc.id}`,
        projectId: "aicode-consumers",
      })),
      applyFailure: vi.fn(),
    };

    const service = new ImageService({
      accountService: mockAccountService as any,
      fetchImpl: mockFetch as any,
    });

    const error = await service.generate("fail all test").catch((e) => e);
    expect(error).toBeInstanceOf(AllAccountsFailedError);
    expect((error as AllAccountsFailedError).failures).toHaveLength(2);
    // One bench: the quota wall on `acc-1`. The `503` from `acc-2` is the channel's.
    expect(mockAccountService.applyFailure).toHaveBeenCalledTimes(1);
    expect(mockAccountService.applyFailure).toHaveBeenCalledWith(
      "acc-1",
      expect.any(UpstreamError),
      "gemini-3.1-flash-image",
    );
  });

  it("calls denyModel on 404 model_not_found and fails over when a second account succeeds", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        text: async () => '{"error":{"message":"Requested entity was not found."}}',
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          response: {
            candidates: [
              { content: { parts: [{ inlineData: { mimeType: "image/jpeg", data: "acc2-404-recovery" } }] } },
            ],
          },
        }),
      });

    const mockAccountService = {
      orderFor: vi.fn().mockResolvedValue([
        { id: "acc-1", email: "user1@test.com" },
        { id: "acc-2", email: "user2@test.com" },
      ]),
      ensureFresh: vi.fn().mockImplementation((acc: { id: string }) => ({
        id: acc.id,
        accessToken: `token-${acc.id}`,
        projectId: "aicode-consumers",
      })),
      markUsed: vi.fn(),
      applyFailure: vi.fn(),
      clearCooldown: vi.fn(),
      denyModel: vi.fn(),
    };

    const service = new ImageService({
      accountService: mockAccountService as any,
      fetchImpl: mockFetch as any,
    });

    const result = await service.generate("A skyline", {});
    expect(result[0]?.b64Json).toBe("acc2-404-recovery");
    expect(mockAccountService.denyModel).toHaveBeenCalledTimes(1);
    expect(mockAccountService.denyModel).toHaveBeenCalledWith("acc-1", "gemini-3.1-flash-image");
    expect(mockAccountService.applyFailure).not.toHaveBeenCalled();
    expect(mockAccountService.markUsed).toHaveBeenCalledWith("acc-2");
  });

  it("calls denyModel on 403 license and rethrows UpstreamError when every account agrees", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      text: async () => '{"error":{"message":"User does not have a valid license of this product."}}',
    });

    const mockAccountService = {
      orderFor: vi.fn().mockResolvedValue([
        { id: "acc-1", email: "user1@test.com" },
        { id: "acc-2", email: "user2@test.com" },
      ]),
      ensureFresh: vi.fn().mockImplementation((acc: { id: string }) => ({
        id: acc.id,
        accessToken: `token-${acc.id}`,
        projectId: "aicode-consumers",
      })),
      markUsed: vi.fn(),
      applyFailure: vi.fn(),
      denyModel: vi.fn(),
    };

    const service = new ImageService({
      accountService: mockAccountService as any,
      fetchImpl: mockFetch as any,
    });

    const error = await service.generate("A forest", {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect(error).not.toBeInstanceOf(AllAccountsFailedError);
    expect(error).toMatchObject({ kind: "license", status: 403 });
    expect(mockAccountService.denyModel).toHaveBeenCalledTimes(2);
    expect(mockAccountService.denyModel).toHaveBeenNthCalledWith(1, "acc-1", "gemini-3.1-flash-image");
    expect(mockAccountService.denyModel).toHaveBeenNthCalledWith(2, "acc-2", "gemini-3.1-flash-image");
    expect(mockAccountService.applyFailure).not.toHaveBeenCalled();
  });

  it("rethrows UpstreamError 404 directly instead of AllAccountsFailedError when every account returns 404", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      text: async () => '{"error":{"message":"Requested entity was not found."}}',
    });

    const mockAccountService = {
      orderFor: vi.fn().mockResolvedValue([
        { id: "acc-1", email: "user1@test.com" },
        { id: "acc-2", email: "user2@test.com" },
      ]),
      ensureFresh: vi.fn().mockImplementation((acc: { id: string }) => ({
        id: acc.id,
        accessToken: `token-${acc.id}`,
        projectId: "aicode-consumers",
      })),
      applyFailure: vi.fn(),
      denyModel: vi.fn(),
    };

    const service = new ImageService({
      accountService: mockAccountService as any,
      fetchImpl: mockFetch as any,
    });

    const error = await service.generate("An ocean", {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect(error).not.toBeInstanceOf(AllAccountsFailedError);
    expect(error).toMatchObject({ kind: "model_not_found", status: 404 });
    expect(mockAccountService.denyModel).toHaveBeenCalledTimes(2);
    expect(mockAccountService.denyModel).toHaveBeenNthCalledWith(1, "acc-1", "gemini-3.1-flash-image");
    expect(mockAccountService.denyModel).toHaveBeenNthCalledWith(2, "acc-2", "gemini-3.1-flash-image");
    expect(mockAccountService.applyFailure).not.toHaveBeenCalled();
  });

  it("does not call denyModel or applyFailure on 400 client_error", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      text: async () => '{"error":{"message":"Invalid argument in request payload"}}',
    });

    const mockAccountService = {
      orderFor: vi.fn().mockResolvedValue([
        { id: "acc-1", email: "user1@test.com" },
        { id: "acc-2", email: "user2@test.com" },
      ]),
      ensureFresh: vi.fn().mockImplementation((acc: { id: string }) => ({
        id: acc.id,
        accessToken: `token-${acc.id}`,
        projectId: "aicode-consumers",
      })),
      applyFailure: vi.fn(),
      denyModel: vi.fn(),
    };

    const service = new ImageService({
      accountService: mockAccountService as any,
      fetchImpl: mockFetch as any,
    });

    const error = await service.generate("A river", {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamError);
    expect(error).not.toBeInstanceOf(AllAccountsFailedError);
    expect(error).toMatchObject({ kind: "client_error", status: 400 });
    expect(mockAccountService.denyModel).not.toHaveBeenCalled();
    expect(mockAccountService.applyFailure).not.toHaveBeenCalled();
  });

  it("throws AllAccountsFailedError when accounts disagree between 404 and 429", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        text: async () => '{"error":{"message":"Requested entity was not found."}}',
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        text: async () => "Quota exceeded",
      });

    const mockAccountService = {
      orderFor: vi.fn().mockResolvedValue([
        { id: "acc-1", email: "user1@test.com" },
        { id: "acc-2", email: "user2@test.com" },
      ]),
      ensureFresh: vi.fn().mockImplementation((acc: { id: string }) => ({
        id: acc.id,
        accessToken: `token-${acc.id}`,
        projectId: "aicode-consumers",
      })),
      applyFailure: vi.fn(),
      denyModel: vi.fn(),
    };

    const service = new ImageService({
      accountService: mockAccountService as any,
      fetchImpl: mockFetch as any,
    });

    const error = await service.generate("A canyon", {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AllAccountsFailedError);
    expect((error as AllAccountsFailedError).failures).toHaveLength(2);
    expect(mockAccountService.denyModel).toHaveBeenCalledTimes(1);
    expect(mockAccountService.denyModel).toHaveBeenCalledWith("acc-1", "gemini-3.1-flash-image");
    expect(mockAccountService.applyFailure).toHaveBeenCalledTimes(1);
    expect(mockAccountService.applyFailure).toHaveBeenCalledWith(
      "acc-2",
      expect.any(UpstreamError),
      "gemini-3.1-flash-image",
    );
  });
});
