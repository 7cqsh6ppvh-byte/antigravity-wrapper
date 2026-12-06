import { afterEach, describe, expect, it } from "vitest";
import {
  applyAccountCatalog,
  applyCatalog,
  clearDeniedModels,
  denyModel,
  getMaxOutputTokens,
  getModelAccess,
  getPublicModels,
  getSupportedEfforts,
  getModelEnum,
  getThinkingConfig,
  normalizeEffort,
  removeAccountCatalog,
  resetRegistryForTests,
  resolveRuntimeModel,
  type CatalogEntry,
  type ReasoningEffort,
} from "../src/config/models.js";
import { CATALOG } from "./fixtures/catalog.js";

const EFFORTS: readonly ReasoningEffort[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

afterEach(() => {
  resetRegistryForTests();
});

describe("normalizeEffort", () => {
  it("accepts the known levels", () => {
    for (const value of EFFORTS) expect(normalizeEffort(value)).toBe(value);
  });

  it("defaults to medium for empty, null, undefined or non-string values", () => {
    expect(normalizeEffort(undefined)).toBe("medium");
    expect(normalizeEffort(null)).toBe("medium");
    expect(normalizeEffort("")).toBe("medium");
    expect(normalizeEffort(42)).toBe("medium");
  });

  it("preserves explicit off", () => {
    expect(normalizeEffort("off")).toBe("off");
  });

  it("throws an error when reasoning_effort is an unrecognized string", () => {
    expect(() => normalizeEffort("super-high")).toThrowError(/Invalid reasoning_effort/);
  });
});

describe("the registry", () => {
  it("advertises one model per family, with the variant list of each", () => {
    applyCatalog(CATALOG);
    const ids = getPublicModels().map((model) => model.id).sort();
    expect(ids).toEqual([
      "claude-opus-4-6",
      "claude-sonnet-4-6",
      "gemini-2.5-flash",
      "gemini-2.5-flash-lite",
      "gemini-2.5-pro",
      "gemini-3-flash",
      "gemini-3.1-flash-lite",
      "gemini-3.5-flash",
      "gemini-3.5-flash-lite",
      "gemini-3.8-flash",
      "gpt-oss-120b",
    ]);
  });

  it("keeps -lite as identity, so the five Flash-Lite aliases stay four models", () => {
    applyCatalog(CATALOG);
    // The backend gives all five ids the same display label, and their ids differ, so the
    // label must not be the key (spec §3.5).
    for (const id of ["gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.5-flash-lite"]) {
      expect(getPublicModels().map((model) => model.id)).toContain(id);
    }
  });

  it("treats an effort suffix as a variant, never as a model", () => {
    applyCatalog(CATALOG);
    const ids = getPublicModels().map((model) => model.id);
    for (const absent of [
      "gemini-3.8-flash-high",
      "gemini-3.8-flash-tiered",
      "gemini-3-flash-agent",
      "claude-opus-4-6-thinking",
    ]) {
      expect(ids).not.toContain(absent);
    }
    const flash = getPublicModels().find((model) => model.id === "gemini-3.8-flash");
    expect(flash?.variants.map((v) => v.runtimeId).sort()).toEqual([
      "gemini-3.8-flash-high",
      "gemini-3.8-flash-low",
      "gemini-3.8-flash-medium",
      "gemini-3.8-flash-tiered",
    ]);
  });

  it("advertises no phantom model, because the catalog is the only source", () => {
    applyCatalog(CATALOG);
    const ids = getPublicModels().map((model) => model.id);
    for (const phantom of ["gemini-3.1-pro", "gemini-3.6-flash", "gemini-3.7-flash"]) {
      expect(ids).not.toContain(phantom);
    }
  });

  it("takes the context window and output cap from the catalog", () => {
    applyCatalog(CATALOG);
    const opus = getPublicModels().find((model) => model.id === "claude-opus-4-6");
    // The static table had no entry for this model at all; the catalog does.
    expect(opus?.contextWindow).toBe(250_000);
    expect(opus?.maxTokens).toBe(64_000);
    expect(getMaxOutputTokens("claude-opus-4-6-thinking")).toBe(64_000);
  });

  it("labels a model from the backend, with the effort parenthesis removed", () => {
    applyCatalog(CATALOG);
    const flash = getPublicModels().find((model) => model.id === "gemini-3.8-flash");
    expect(flash?.label).toBe("Gemini 3.8 Flash");
    const opus = getPublicModels().find((model) => model.id === "claude-opus-4-6");
    expect(opus?.label).toBe("Claude Opus 4.6");
  });

  it("falls back to the public id when no variant carries a real label", () => {
    applyCatalog([{ id: "gemini-3.8-flash-tiered", displayName: "-", maxTokens: 100, maxOutputTokens: 50, supportsThinking: true, thinkingBudget: -1 }]);
    expect(getPublicModels()[0]?.label).toBe("gemini-3.8-flash");
  });

  it("survives a catalog entry with missing numbers", () => {
    // A partial entry must still be advertised and resolvable: dropping it would hide a
    // model the account can serve, and throwing would lose the whole refresh.
    applyCatalog([{ id: "gemini-9.9-flash-low", displayName: "Gemini 9.9 Flash (Low)", maxTokens: null, maxOutputTokens: null, supportsThinking: false, thinkingBudget: null }]);
    expect(getPublicModels().map((model) => model.id)).toEqual(["gemini-9.9-flash"]);
    expect(getPublicModels()[0]?.contextWindow).toBe(0);
    expect(getMaxOutputTokens("gemini-9.9-flash-low")).toBe(64_000);
  });

  it("unions across refreshes, so a model only one account offers survives", () => {
    applyCatalog(CATALOG);
    applyCatalog([{ id: "gpt-5-medium", displayName: "GPT-5 (Medium)", maxTokens: 1000, maxOutputTokens: 100, supportsThinking: false, thinkingBudget: null }]);
    const ids = getPublicModels().map((model) => model.id);
    expect(ids).toContain("gpt-5");
    // The first catalog is still there: the registry accumulates.
    expect(ids).toContain("claude-opus-4-6");
  });

  it("ignores ids outside the families, the internals, disabled entries and unsupported image models", () => {
    applyCatalog([
      { id: "chat_20706", displayName: "-", maxTokens: 1, maxOutputTokens: 1, supportsThinking: false, thinkingBudget: null },
      { id: "tab_flash_lite_preview", displayName: "-", maxTokens: 1, maxOutputTokens: 1, supportsThinking: false, thinkingBudget: null },
      { id: "gemini-3-pro-image", displayName: "Gemini 3 Pro Image", maxTokens: 1, maxOutputTokens: 1, supportsThinking: false, thinkingBudget: null },
      { id: "gemini-4-argon-disabled", displayName: "Gemini 4 Argon", maxTokens: 1_048_576, maxOutputTokens: 65_536, supportsThinking: true, thinkingBudget: null },
      { id: "gemini-4-hydrogen-disabled", displayName: "Gemini 4 Hydrogen", maxTokens: 1_048_576, maxOutputTokens: 262_144, supportsThinking: true, thinkingBudget: null },
      { id: "llama-4-scout", displayName: "Llama 4 Scout", maxTokens: 1, maxOutputTokens: 1, supportsThinking: false, thinkingBudget: null },
    ]);
    expect(getPublicModels()).toEqual([]);
  });

  it("folds -xhigh and compound -tiered-* suffixes into a single model without leaking variant ids", () => {
    applyCatalog([
      { id: "gemini-4-hydrogen-low", displayName: "Gemini 4 Hydrogen (Low)", maxTokens: 1_048_576, maxOutputTokens: 262_144, supportsThinking: true, thinkingBudget: null, thinkingLevel: 1 },
      { id: "gemini-4-hydrogen-medium", displayName: "Gemini 4 Hydrogen (Medium)", maxTokens: 1_048_576, maxOutputTokens: 262_144, supportsThinking: true, thinkingBudget: null, thinkingLevel: 2 },
      { id: "gemini-4-hydrogen-high", displayName: "Gemini 4 Hydrogen (High)", maxTokens: 1_048_576, maxOutputTokens: 262_144, supportsThinking: true, thinkingBudget: null, thinkingLevel: 3 },
      { id: "gemini-4-hydrogen-xhigh", displayName: "Gemini 4 Hydrogen (XHigh)", maxTokens: 1_048_576, maxOutputTokens: 262_144, supportsThinking: true, thinkingBudget: null, thinkingLevel: 100 },
      { id: "gemini-4-hydrogen-tiered-high", displayName: "Gemini 4 Hydrogen (High)", maxTokens: 1_048_576, maxOutputTokens: 262_144, supportsThinking: true, thinkingBudget: null, thinkingLevel: 3 },
      { id: "gemini-4-hydrogen-tiered-xhigh", displayName: "Gemini 4 Hydrogen (XHigh)", maxTokens: 1_048_576, maxOutputTokens: 262_144, supportsThinking: true, thinkingBudget: null, thinkingLevel: 100 },
    ]);
    const models = getPublicModels();
    expect(models.map((m) => m.id)).toEqual(["gemini-4-hydrogen"]);
    expect(getSupportedEfforts(models[0]!)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(resolveRuntimeModel("gemini-4-hydrogen", "high")).toBe("gemini-4-hydrogen-high");
    expect(resolveRuntimeModel("gemini-4-hydrogen", "xhigh")).toBe("gemini-4-hydrogen-xhigh");
    expect(getThinkingConfig("gemini-4-hydrogen-xhigh", "xhigh")).toEqual({
      includeThoughts: true,
      thinkingLevel: "XHIGH",
    });
  });

  it("falls back to -tiered-* variants when direct variants are absent", () => {
    applyCatalog([
      { id: "gemini-4-hydrogen-tiered-high", displayName: "Gemini 4 Hydrogen (High)", maxTokens: 1_048_576, maxOutputTokens: 262_144, supportsThinking: true, thinkingBudget: null },
      { id: "gemini-4-hydrogen-tiered-xhigh", displayName: "Gemini 4 Hydrogen (XHigh)", maxTokens: 1_048_576, maxOutputTokens: 262_144, supportsThinking: true, thinkingBudget: null },
    ]);
    expect(getPublicModels().map((m) => m.id)).toEqual(["gemini-4-hydrogen"]);
    expect(resolveRuntimeModel("gemini-4-hydrogen", "high")).toBe("gemini-4-hydrogen-tiered-high");
    expect(resolveRuntimeModel("gemini-4-hydrogen", "xhigh")).toBe("gemini-4-hydrogen-tiered-xhigh");
  });
});

describe("resolveRuntimeModel", () => {
  it("resolves a single-variant group at every effort", () => {
    applyCatalog(CATALOG);
    // The reported bug: the only Opus in the catalog is `-thinking`, so every effort must
    // reach it. Sending the stripped id returned 404 (spec §3.2).
    for (const effort of EFFORTS) {
      expect(resolveRuntimeModel("claude-opus-4-6", effort)).toBe("claude-opus-4-6-thinking");
    }
    for (const effort of EFFORTS) {
      expect(resolveRuntimeModel("claude-sonnet-4-6", effort)).toBe("claude-sonnet-4-6");
    }
  });

  it("picks the nearest degree for a multi-variant group", () => {
    applyCatalog(CATALOG);
    expect(resolveRuntimeModel("gemini-3.8-flash", "off")).toBe("gemini-3.8-flash-low");
    expect(resolveRuntimeModel("gemini-3.8-flash", "minimal")).toBe("gemini-3.8-flash-low");
    expect(resolveRuntimeModel("gemini-3.8-flash", "medium")).toBe("gemini-3.8-flash-medium");
    expect(resolveRuntimeModel("gemini-3.8-flash", "high")).toBe("gemini-3.8-flash-high");
  });

  it("never resolves above what was asked when the degree ties", () => {
    applyCatalog(CATALOG);
    // `-high` and `-tiered` are both degree 4. `xhigh` asks for the top and gets the
    // lexicographically first of the equals, which is not a promotion beyond the request.
    expect(resolveRuntimeModel("gemini-3.8-flash", "xhigh")).toBe("gemini-3.8-flash-high");
    // `-high` matches the effort name, so it wins over the other degree-4 variant.
    expect(resolveRuntimeModel("gemini-3.8-flash", "high")).toBe("gemini-3.8-flash-high");
  });

  it("resolves a two-variant group at both ends", () => {
    applyCatalog(CATALOG);
    expect(resolveRuntimeModel("gemini-3.5-flash", "low")).toBe("gemini-3.5-flash-low");
    expect(resolveRuntimeModel("gemini-3.5-flash", "high")).toBe("gemini-3.5-flash-low");
    expect(resolveRuntimeModel("gemini-2.5-flash", "high")).toBe("gemini-2.5-flash-thinking");
    expect(resolveRuntimeModel("gemini-3-flash", "high")).toBe("gemini-3-flash-agent");
  });

  it("reaches the lowest variant only through off and minimal", () => {
    applyCatalog(CATALOG);
    // For a group whose variants sit at degrees 0 and 1, nearest-with-tie-down sends every
    // effort from `low` up to the degree-1 variant; only "the lowest available" selects
    // degree 0. Pinning it keeps that from reading as an accident later.
    expect(resolveRuntimeModel("gemini-3.5-flash", "off")).toBe("gemini-3.5-flash-extra-low");
    expect(resolveRuntimeModel("gemini-3.5-flash", "minimal")).toBe("gemini-3.5-flash-extra-low");
    expect(resolveRuntimeModel("gemini-3.5-flash", "medium")).toBe("gemini-3.5-flash-low");
    expect(resolveRuntimeModel("gemini-3.5-flash", "xhigh")).toBe("gemini-3.5-flash-low");
  });

  it("returns the id itself when the registry does not know it", () => {
    applyCatalog(CATALOG);
    expect(resolveRuntimeModel("gemini-9.9-flash", "high")).toBe("gemini-9.9-flash");
  });

  it("is deterministic: one public id plus one effort yields one runtime id", () => {
    applyCatalog(CATALOG);
    for (const model of getPublicModels()) {
      for (const effort of EFFORTS) {
        expect(resolveRuntimeModel(model.id, effort)).toBe(resolveRuntimeModel(model.id, effort));
      }
    }
  });

  it("only ever resolves to a runtime id the catalog listed", () => {
    applyCatalog(CATALOG);
    const listed = new Set(CATALOG.map((entry) => entry.id));
    // The reachability invariant: nothing advertised can resolve to an id the backend
    // does not have. This is the test that would have caught the reported bug.
    for (const model of getPublicModels()) {
      for (const effort of EFFORTS) {
        expect(listed.has(resolveRuntimeModel(model.id, effort))).toBe(true);
      }
    }
  });
});

describe("getModelEnum", () => {
  it("returns the backend enum the client puts in labels.model_enum", () => {
    applyCatalog([
      {
        id: "gemini-3.8-flash-high",
        displayName: "Gemini 3.8 Flash (High)",
        maxTokens: 1_048_576,
        maxOutputTokens: 65_536,
        supportsThinking: true,
        thinkingBudget: -1,
        backendEnum: "MODEL_PLACEHOLDER_M318",
      },
    ]);
    expect(getModelEnum("gemini-3.8-flash-high")).toBe("MODEL_PLACEHOLDER_M318");
  });

  it("returns null for an id the catalog never described", () => {
    expect(getModelEnum("gemini-9.9-flash")).toBeNull();
  });
});

describe("getThinkingConfig", () => {
  it("forces thinking off when the effort is off, whatever the catalog says", () => {
    applyCatalog(CATALOG);
    for (const runtimeId of ["gemini-3.8-flash-high", "claude-opus-4-6-thinking", "gpt-oss-120b-medium"]) {
      expect(getThinkingConfig(runtimeId, "off")).toEqual({ includeThoughts: false });
    }
  });

  it("maps the variant degree to the wire thinking level the client sends", () => {
    // Measured 2026-11-09: gemini-3.8-flash-high (degree 4 here) is sent as HIGH.
    applyCatalog(CATALOG);
    expect(getThinkingConfig("gemini-3.8-flash-high", "high")).toEqual({
      includeThoughts: true,
      thinkingLevel: "HIGH",
    });
    expect(getThinkingConfig("gemini-3.8-flash-medium", "medium")).toEqual({
      includeThoughts: true,
      thinkingLevel: "MEDIUM",
    });
    expect(getThinkingConfig("gemini-3.8-flash-low", "low")).toEqual({
      includeThoughts: true,
      thinkingLevel: "LOW",
    });
    expect(getThinkingConfig("gemini-3.5-flash-extra-low", "minimal")).toEqual({
      includeThoughts: true,
      thinkingLevel: "MINIMAL",
    });
  });

  it("falls back to the catalog budget where no level maps", () => {
    applyCatalog(CATALOG);
    // The canonical id has degree 2, which the client spells MODEL_DEFAULT; the budget the
    // catalog reports is the only measured value there, so it is what gets sent.
    expect(getThinkingConfig("gemini-2.5-pro", "medium")).toEqual({
      includeThoughts: true,
      thinkingBudget: 1024,
    });
  });

  it("maps reasoning_effort to thinkingLevel for degree-2 models without a positive thinkingBudget", () => {
    applyCatalog([
      {
        id: "gemini-4-hydrogen-sonar",
        displayName: "Gemini 4 Hydrogen Sonar",
        maxTokens: 1_048_576,
        maxOutputTokens: 262_144,
        supportsThinking: true,
        thinkingBudget: null,
      },
    ]);
    expect(getThinkingConfig("gemini-4-hydrogen-sonar", "minimal")).toEqual({
      includeThoughts: true,
      thinkingLevel: "MINIMAL",
    });
    expect(getThinkingConfig("gemini-4-hydrogen-sonar", "low")).toEqual({
      includeThoughts: true,
      thinkingLevel: "LOW",
    });
    expect(getThinkingConfig("gemini-4-hydrogen-sonar", "medium")).toEqual({
      includeThoughts: true,
      thinkingLevel: "MEDIUM",
    });
    expect(getThinkingConfig("gemini-4-hydrogen-sonar", "high")).toEqual({
      includeThoughts: true,
      thinkingLevel: "HIGH",
    });
    // getSupportedEfforts(gemini-4-hydrogen-sonar) is ["low", "medium", "high"], so xhigh caps to HIGH.
    expect(getThinkingConfig("gemini-4-hydrogen-sonar", "xhigh")).toEqual({
      includeThoughts: true,
      thinkingLevel: "HIGH",
    });
    expect(getThinkingConfig("gemini-4-hydrogen-sonar", "off")).toEqual({
      includeThoughts: false,
    });
  });

  it("reports no thinking for a model the catalog says cannot think", () => {
    applyCatalog([{ id: "gemini-9.9-flash-low", displayName: null, maxTokens: 100, maxOutputTokens: 50, supportsThinking: false, thinkingBudget: null }]);
    expect(getThinkingConfig("gemini-9.9-flash-low", "high")).toEqual({ includeThoughts: false });
  });

  it("reports no thinking for an unknown runtime id rather than throwing", () => {
    applyCatalog(CATALOG);
    expect(getThinkingConfig("nao-existe", "high")).toEqual({ includeThoughts: false });
  });
});

describe("getMaxOutputTokens", () => {
  it("reads the catalog and falls back when the id is unknown", () => {
    applyCatalog(CATALOG);
    expect(getMaxOutputTokens("gpt-oss-120b-medium")).toBe(32_768);
    expect(getMaxOutputTokens("gemini-2.5-pro")).toBe(65_535);
    expect(getMaxOutputTokens("nao-existe")).toBe(64_000);
  });
});

describe("getSupportedEfforts", () => {
  it("returns undefined when no variant supports thinking", () => {
    applyCatalog([
      { id: "gemini-3.1-flash-image", displayName: "Image", maxTokens: 100, maxOutputTokens: 50, supportsThinking: false, thinkingBudget: null },
    ]);
    const model = getPublicModels()[0]!;
    expect(getSupportedEfforts(model)).toBeUndefined();
  });

  it("extracts explicit effort variants when available", () => {
    applyCatalog(CATALOG);
    const flash = getPublicModels().find((m) => m.id === "gemini-3.8-flash")!;
    expect(getSupportedEfforts(flash)).toEqual(["low", "medium", "high"]);
  });

  it("extracts extra-high as xhigh when present in variants", () => {
    applyCatalog([
      { id: "gpt-custom-low", displayName: null, maxTokens: 100, maxOutputTokens: 50, supportsThinking: true, thinkingBudget: 1000 },
      { id: "gpt-custom-extra-high", displayName: null, maxTokens: 100, maxOutputTokens: 50, supportsThinking: true, thinkingBudget: 4000 },
    ]);
    const custom = getPublicModels()[0]!;
    expect(getSupportedEfforts(custom)).toEqual(["low", "xhigh"]);
  });

  it("falls back to family capabilities for single-variant thinking models", () => {
    applyCatalog(CATALOG);
    const pro = getPublicModels().find((m) => m.id === "gemini-2.5-pro")!;
    expect(getSupportedEfforts(pro)).toEqual(["low", "medium", "high"]);

    const opus = getPublicModels().find((m) => m.id === "claude-opus-4-6")!;
    expect(getSupportedEfforts(opus)).toEqual(["low", "medium", "high", "xhigh"]);

    const sonnet = getPublicModels().find((m) => m.id === "claude-sonnet-4-6")!;
    expect(getSupportedEfforts(sonnet)).toEqual(["low", "medium", "high"]);

    const gptOss = getPublicModels().find((m) => m.id === "gpt-oss-120b")!;
    expect(getSupportedEfforts(gptOss)).toEqual(["low", "medium", "high"]);
  });
});

function makeEntry(id: string, overrides: Partial<CatalogEntry> = {}): CatalogEntry {
  return {
    id,
    displayName: overrides.displayName ?? null,
    maxTokens: overrides.maxTokens ?? 1_048_576,
    maxOutputTokens: overrides.maxOutputTokens ?? 65_536,
    supportsThinking: overrides.supportsThinking ?? true,
    thinkingBudget: overrides.thinkingBudget ?? -1,
    ...(overrides.backendEnum !== undefined ? { backendEnum: overrides.backendEnum } : {}),
    ...(overrides.thinkingLevel !== undefined ? { thinkingLevel: overrides.thinkingLevel } : {}),
  };
}

describe("per-account catalog and runtime denials", () => {
  it("tracks per-account access states and preserves previous list on empty refresh", () => {
    expect(getModelAccess("acc-never", "gemini-3.8-flash-high")).toBe("unknown");

    applyAccountCatalog("acc-1", [
      makeEntry("gemini-3.8-flash-high", { displayName: "Gemini 3.8 Flash (High)" }),
      makeEntry("claude-opus-4-6-thinking", { displayName: "Claude Opus 4.6 (Thinking)" }),
      makeEntry("chat_20706", { displayName: "-" }),
    ]);

    expect(getModelAccess("acc-1", "gemini-3.8-flash-high")).toBe("confirmed");
    expect(getModelAccess("acc-1", "claude-opus-4-6-thinking")).toBe("confirmed");
    expect(getModelAccess("acc-1", "gemini-3.8-flash-low")).toBe("denied");
    expect(getModelAccess("acc-1", "chat_20706")).toBe("denied");
    expect(getModelAccess("acc-never", "gemini-3.8-flash-high")).toBe("unknown");

    // Empty refresh preserves previous list and leaves unrefreshed accounts as unknown.
    applyAccountCatalog("acc-1", []);
    applyAccountCatalog("acc-never", []);
    expect(getModelAccess("acc-1", "gemini-3.8-flash-high")).toBe("confirmed");
    expect(getModelAccess("acc-never", "gemini-3.8-flash-high")).toBe("unknown");

    // Non-empty refresh replaces the previous account catalog.
    applyAccountCatalog("acc-1", [makeEntry("gemini-2.5-pro", { displayName: "Gemini 2.5 Pro" })]);
    expect(getModelAccess("acc-1", "gemini-2.5-pro")).toBe("confirmed");
    expect(getModelAccess("acc-1", "gemini-3.8-flash-high")).toBe("denied");
  });

  it("unions only activeAccountIds when provided, or all accounts plus unscoped entries when omitted", () => {
    applyAccountCatalog("acc-1", [makeEntry("gemini-3.8-flash-high", { displayName: "Gemini 3.8 Flash (High)" })]);
    applyAccountCatalog("acc-2", [makeEntry("claude-opus-4-6-thinking", { displayName: "Claude Opus 4.6 (Thinking)" })]);

    expect(getPublicModels(new Set(["acc-1", "acc-2"])).map((m) => m.id).sort()).toEqual([
      "claude-opus-4-6",
      "gemini-3.8-flash",
    ]);

    // Disabling acc-2 drops its exclusive model.
    expect(getPublicModels(new Set(["acc-1"])).map((m) => m.id)).toEqual(["gemini-3.8-flash"]);

    // Adding an unscoped catalog accumulates with per-account catalogs when omitted or when an account is active.
    applyCatalog([makeEntry("gemini-2.5-pro", { displayName: "Gemini 2.5 Pro" })]);

    expect(getPublicModels().map((m) => m.id).sort()).toEqual([
      "claude-opus-4-6",
      "gemini-2.5-pro",
      "gemini-3.8-flash",
    ]);

    // An unrefreshed active account keeps unscoped models advertised because its access is "unknown".
    expect(getPublicModels(new Set(["acc-1", "acc-unknown"])).map((m) => m.id).sort()).toEqual([
      "gemini-2.5-pro",
      "gemini-3.8-flash",
    ]);

    // Removing acc-2 drops its exclusive model from the unscoped union too.
    removeAccountCatalog("acc-2");
    expect(getPublicModels().map((m) => m.id).sort()).toEqual([
      "gemini-2.5-pro",
      "gemini-3.8-flash",
    ]);
  });

  it("keeps unscoped applyCatalog models visible alongside per-account catalogs unless explicitly runtime-denied", () => {
    applyCatalog([makeEntry("gemini-3.8-flash-low", { displayName: "Gemini 3.8 Flash (Low)" })]);
    applyAccountCatalog("a1", [makeEntry("gemini-3.6-flash-low", { displayName: "Gemini 3.6 Flash (Low)" })]);

    expect(getPublicModels(new Set(["a1"]), 1000).map((m) => m.id).sort()).toEqual([
      "gemini-3.6-flash",
      "gemini-3.8-flash",
    ]);

    // Explicit runtime denial on a1 hides the unscoped model until expiry.
    denyModel("a1", "gemini-3.8-flash-low", 2000);
    expect(getPublicModels(new Set(["a1"]), 1000).map((m) => m.id)).toEqual(["gemini-3.6-flash"]);
    expect(getPublicModels(new Set(["a1"]), 2000).map((m) => m.id).sort()).toEqual([
      "gemini-3.6-flash",
      "gemini-3.8-flash",
    ]);
  });

  it("handles empty activeAccountIds Set differently for unscoped vs per-account catalogs", () => {
    applyCatalog([makeEntry("gemini-2.5-pro", { displayName: "Gemini 2.5 Pro" })]);
    expect(getPublicModels(new Set()).map((m) => m.id)).toEqual(["gemini-2.5-pro"]);

    resetRegistryForTests();
    applyAccountCatalog("acc-1", [makeEntry("gemini-3.8-flash-high", { displayName: "Gemini 3.8 Flash (High)" })]);
    expect(getPublicModels(new Set())).toEqual([]);
  });

  it("applies temporary runtime denials, prunes expired denials, and clears immediately", () => {
    applyAccountCatalog("acc-1", [makeEntry("gemini-3.8-flash-high")]);

    denyModel("acc-1", "gemini-3.8-flash-high", 1000);
    denyModel("acc-unknown", "gemini-3.8-flash-high", 1000);

    expect(getModelAccess("acc-1", "gemini-3.8-flash-high", 999)).toBe("denied");
    expect(getModelAccess("acc-unknown", "gemini-3.8-flash-high", 999)).toBe("denied");

    // Boundary expiresAt <= now prunes the denial and restores original access.
    expect(getModelAccess("acc-1", "gemini-3.8-flash-high", 1000)).toBe("confirmed");
    expect(getModelAccess("acc-unknown", "gemini-3.8-flash-high", 1000)).toBe("unknown");

    // Confirm entry was actually pruned even when checked at an earlier timestamp.
    expect(getModelAccess("acc-1", "gemini-3.8-flash-high", 500)).toBe("confirmed");
    expect(getModelAccess("acc-unknown", "gemini-3.8-flash-high", 500)).toBe("unknown");

    // clearDeniedModels clears denials immediately while preserving account catalog.
    denyModel("acc-1", "gemini-3.8-flash-high", 2000);
    expect(getModelAccess("acc-1", "gemini-3.8-flash-high", 1000)).toBe("denied");
    clearDeniedModels("acc-1");
    expect(getModelAccess("acc-1", "gemini-3.8-flash-high", 1000)).toBe("confirmed");
    expect(getModelAccess("acc-1", "gemini-2.5-pro", 1000)).toBe("denied");

    // removeAccountCatalog clears both catalog and denials immediately.
    denyModel("acc-1", "gemini-3.8-flash-high", 2000);
    expect(getModelAccess("acc-1", "gemini-3.8-flash-high", 1000)).toBe("denied");
    removeAccountCatalog("acc-1");
    expect(getModelAccess("acc-1", "gemini-3.8-flash-high", 1000)).toBe("unknown");
    applyAccountCatalog("acc-1", [makeEntry("gemini-3.8-flash-high")]);
    expect(getModelAccess("acc-1", "gemini-3.8-flash-high", 1000)).toBe("confirmed");
  });

  it("hides a public model only when every variant is denied across all active accounts without stripping variants", () => {
    applyAccountCatalog("acc-1", [
      makeEntry("gemini-3.8-flash-low", { displayName: "Gemini 3.8 Flash (Low)", maxOutputTokens: 16_000 }),
      makeEntry("gemini-3.8-flash-high", {
        displayName: "Gemini 3.8 Flash (High)",
        maxOutputTokens: 32_000,
        backendEnum: "MODEL_FLASH_HIGH",
      }),
    ]);
    applyAccountCatalog("acc-2", [
      makeEntry("gemini-3.8-flash-low", { displayName: "Gemini 3.8 Flash (Low)", maxOutputTokens: 16_000 }),
      makeEntry("gemini-3.8-flash-high", {
        displayName: "Gemini 3.8 Flash (High)",
        maxOutputTokens: 32_000,
        backendEnum: "MODEL_FLASH_HIGH",
      }),
    ]);

    const active = new Set(["acc-1", "acc-2"]);
    denyModel("acc-1", "gemini-3.8-flash-high", 2000);
    denyModel("acc-2", "gemini-3.8-flash-high", 2000);

    // -low remains un-denied, so public model stays advertised with BOTH variants intact.
    const visible = getPublicModels(active, 1000);
    expect(visible.map((m) => m.id)).toEqual(["gemini-3.8-flash"]);
    expect(visible[0]?.variants.map((v) => v.runtimeId).sort()).toEqual([
      "gemini-3.8-flash-high",
      "gemini-3.8-flash-low",
    ]);
    // No silent downgrade from "high" to "-low".
    expect(resolveRuntimeModel("gemini-3.8-flash", "high", active, 1000)).toBe("gemini-3.8-flash-high");

    // Once every variant is denied across all active accounts, the public model is hidden.
    denyModel("acc-1", "gemini-3.8-flash-low", 2000);
    denyModel("acc-2", "gemini-3.8-flash-low", 2000);
    expect(getPublicModels(active, 1000)).toEqual([]);
    expect(resolveRuntimeModel("gemini-3.8-flash", "high", active, 1000)).toBe("gemini-3.8-flash");

    // Variant metadata remains accessible across all discovered catalogs even when hidden for active accounts.
    expect(getModelEnum("gemini-3.8-flash-high")).toBe("MODEL_FLASH_HIGH");
    expect(getMaxOutputTokens("gemini-3.8-flash-high")).toBe(32_000);
    expect(getThinkingConfig("gemini-3.8-flash-high", "high")).toEqual({
      includeThoughts: true,
      thinkingLevel: "HIGH",
    });
  });

  it("preserves first-seen unscoped entries per trimmed runtimeId across repeated applyCatalog calls", () => {
    applyCatalog([
      makeEntry(" gemini-3.8-flash-high ", {
        displayName: "First Flash (High)",
        maxOutputTokens: 12_345,
        backendEnum: "ENUM_FIRST",
      }),
    ]);
    applyCatalog([
      makeEntry("gemini-3.8-flash-high", {
        displayName: "Second Flash (High)",
        maxOutputTokens: 99_999,
        backendEnum: "ENUM_SECOND",
      }),
    ]);

    const models = getPublicModels();
    expect(models).toHaveLength(1);
    expect(models[0]?.label).toBe("First Flash");
    expect(getMaxOutputTokens("gemini-3.8-flash-high")).toBe(12_345);
    expect(getModelEnum("gemini-3.8-flash-high")).toBe("ENUM_FIRST");
  });

  it("trims whitespace around runtimeModel in denyModel and getModelAccess", () => {
    applyAccountCatalog("acc-1", [makeEntry("gemini-3.8-flash-high")]);
    expect(getModelAccess("acc-1", " gemini-3.8-flash-high ", 1000)).toBe("confirmed");

    denyModel("acc-1", " gemini-3.8-flash-high ", 2000);
    expect(getModelAccess("acc-1", "gemini-3.8-flash-high", 1000)).toBe("denied");
    expect(getModelAccess("acc-1", "  gemini-3.8-flash-high  ", 1000)).toBe("denied");
    expect(getModelAccess("acc-1", " gemini-3.8-flash-high ", 2000)).toBe("confirmed");
  });
});
