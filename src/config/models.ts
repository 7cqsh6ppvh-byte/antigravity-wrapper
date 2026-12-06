export type ReasoningEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export type EffortLevel = ReasoningEffort;

export const EFFORTS: readonly ReasoningEffort[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

export class InvalidEffortError extends Error {
  constructor(raw: string) {
    super(`Invalid reasoning_effort '${raw}'. Supported values: ${EFFORTS.join(", ")}`);
    this.name = "InvalidEffortError";
  }
}

/**
 * Normalizes reasoning effort input.
 * Undefined, null, empty string, or non-string falls back to "medium" per OpenAI standard.
 * An unrecognized non-empty string throws InvalidEffortError (spec D6).
 */
export function normalizeEffort(raw: unknown): ReasoningEffort {
  if (raw === undefined || raw === null || raw === "") return "medium";
  if (typeof raw === "string") {
    if ((EFFORTS as readonly string[]).includes(raw)) {
      return raw as ReasoningEffort;
    }
    throw new InvalidEffortError(raw);
  }
  return "medium";
}

/** One entry as the catalog reports it. Numbers are null when the backend omits them. */
export interface CatalogEntry {
  id: string;
  displayName: string | null;
  maxTokens: number | null;
  maxOutputTokens: number | null;
  supportsThinking: boolean;
  thinkingBudget: number | null;
  /** The backend's model enum, the value the client puts in `labels.model_enum`. */
  backendEnum?: string | null;
  /** The backend's own thinking level for the model, when it reports one. */
  thinkingLevel?: number | null;
}

export interface CatalogVariant {
  runtimeId: string;
  /** The effort suffix this runtime id carried, or null for the canonical id. */
  suffix: string | null;
  /** Outermost effort token when a runtime id carries compound suffixes (e.g. `-tiered-high`). */
  effortSuffix: string | null;
  degree: number;
  maxOutputTokens: number;
  supportsThinking: boolean;
  thinkingBudget: number;
  backendEnum: string | null;
  thinkingLevel: number | null;
}

export interface CatalogModel {
  id: string;
  label: string;
  contextWindow: number;
  maxTokens: number;
  variants: CatalogVariant[];
}

/**
 * The effort suffixes, longest first so `-extra-low` is consumed before `-low` matches
 * inside it. `-lite`, `-pro` and `-flash` are absent on purpose: they are identity, not
 * effort (spec D2, D3).
 */
const EFFORT_SUFFIXES = ["extra-low", "extra-high", "xhigh", "low", "medium", "high", "thinking", "tiered", "agent"] as const;

/**
 * How much reasoning a suffix asks for. 2 is the canonical id with no suffix. An
 * unrecognised suffix takes the canonical degree rather than throwing.
 */
const DEGREE: Record<string, number> = {
  "extra-low": 0,
  low: 1,
  medium: 3,
  thinking: 3,
  high: 4,
  tiered: 4,
  agent: 4,
  "extra-high": 5,
  xhigh: 5,
};
const CANONICAL_DEGREE = 2;

/** The degree each effort asks for; -1 means "the lowest this model offers". */
const TARGET_DEGREE: Record<ReasoningEffort, number> = {
  off: -1,
  minimal: -1,
  low: 1,
  medium: 3,
  high: 4,
  xhigh: 5,
};

const FALLBACK_MAX_OUTPUT_TOKENS = 64_000;

function isCatalogModel(id: string): boolean {
  if (!/^(gemini-|claude-|gpt-)/i.test(id)) return false;
  if (/^(chat_|tab_)/i.test(id)) return false;
  if (/-disabled$/i.test(id)) return false;
  if (/image/i.test(id) && id.toLowerCase() !== "gemini-3.1-flash-image") return false;
  return true;
}

function splitSuffix(runtimeId: string): { base: string; suffix: string | null; effortSuffix: string | null } {
  let base = runtimeId;
  const stripped: string[] = [];
  while (true) {
    let matched: string | null = null;
    for (const suffix of EFFORT_SUFFIXES) {
      if (base.endsWith(`-${suffix}`)) {
        matched = suffix;
        base = base.slice(0, -(suffix.length + 1));
        stripped.unshift(suffix);
        break;
      }
    }
    if (matched === null) break;
  }
  if (stripped.length === 0) return { base: runtimeId, suffix: null, effortSuffix: null };
  return {
    base,
    suffix: stripped.join("-"),
    effortSuffix: stripped[stripped.length - 1] ?? null,
  };
}

/** The backend's label with its effort parenthesis removed, or the fallback. */
function labelOf(entry: CatalogEntry, fallback: string): string {
  const raw = entry.displayName?.trim();
  if (!raw || raw === "-") return fallback;
  const stripped = raw.replace(/\s*\([^)]*\)\s*$/, "").trim();
  return stripped.length > 0 ? stripped : fallback;
}

/** Per-account reachability of a runtime model. */
export type ModelAccess = "confirmed" | "unknown" | "denied";

/**
 * Unscoped catalog entries (from legacy callers or tests without an account id).
 * Appends new entries preserving first-seen per trimmed `runtimeId`.
 */
let unscopedEntries: CatalogEntry[] = [];
const unscopedSeenRuntimeIds = new Set<string>();

/** Per-account discovered catalog entries keyed by account id. */
let accountCatalogs = new Map<string, CatalogEntry[]>();

/**
 * Negative exclusion registry: per-account runtime model denials mapped to expiration
 * timestamp (`expiresAt` ms). Active while `expiresAt > now`.
 */
let deniedModels = new Map<string, Map<string, number>>();

/**
 * Derived union of `unscopedEntries` and all `accountCatalogs`, keyed by public id.
 * Keeps every discovered family and variant across the pool (spec D8, §8).
 */
let allModels = new Map<string, CatalogModel>();

/** Derived index across all discovered variants, keyed by `runtimeId`. */
let allVariantsIndex = new Map<string, { model: CatalogModel; variant: CatalogVariant }>();

/**
 * Pure helper folding raw catalog entries into public `CatalogModel` groups.
 *
 * Entries are sorted by trimmed runtime id first, so the outcome does not depend on the
 * backend's JSON key order: a group's label and its variant order are then the same on
 * every run.
 */
function buildModels(entries: readonly CatalogEntry[]): Map<string, CatalogModel> {
  const models = new Map<string, CatalogModel>();
  for (const entry of [...entries].sort((left, right) =>
    left.id.trim().localeCompare(right.id.trim()),
  )) {
    const runtimeId = entry.id.trim();
    if (!isCatalogModel(runtimeId)) continue;

    const { base, suffix, effortSuffix } = splitSuffix(runtimeId);
    const variant: CatalogVariant = {
      runtimeId,
      suffix,
      effortSuffix,
      degree: effortSuffix === null ? CANONICAL_DEGREE : (DEGREE[effortSuffix] ?? CANONICAL_DEGREE),
      maxOutputTokens: entry.maxOutputTokens ?? 0,
      supportsThinking: entry.supportsThinking,
      thinkingBudget: entry.thinkingBudget ?? 0,
      backendEnum: entry.backendEnum ?? null,
      thinkingLevel: entry.thinkingLevel ?? null,
    };

    const existing = models.get(base);
    if (existing) {
      if (!existing.variants.some((known) => known.runtimeId === runtimeId)) {
        existing.variants.push(variant);
      }
      // A real label beats a fallback wherever in the group it arrives: the `-tiered`
      // entry carries "-", so without this a group could be labelled by its id.
      if (existing.label === existing.id) {
        const label = labelOf(entry, existing.id);
        if (label !== existing.id) existing.label = label;
      }
      continue;
    }

    models.set(base, {
      id: base,
      label: labelOf(entry, base),
      contextWindow: entry.maxTokens ?? 0,
      maxTokens: entry.maxOutputTokens ?? 0,
      variants: [variant],
    });
  }
  return models;
}

function rebuildAllModels(): void {
  const allEntries: CatalogEntry[] = [...unscopedEntries];
  for (const entries of accountCatalogs.values()) {
    allEntries.push(...entries);
  }
  allModels = buildModels(allEntries);
  const variantsIndex = new Map<string, { model: CatalogModel; variant: CatalogVariant }>();
  for (const model of allModels.values()) {
    for (const variant of model.variants) {
      variantsIndex.set(variant.runtimeId, { model, variant });
    }
  }
  allVariantsIndex = variantsIndex;
}

/**
 * Folds unscoped catalog entries into the registry, preserving first-seen entries per
 * trimmed `runtimeId` across repeated calls.
 */
export function applyCatalog(entries: readonly CatalogEntry[]): void {
  let added = false;
  for (const entry of [...entries].sort((left, right) =>
    left.id.trim().localeCompare(right.id.trim()),
  )) {
    const runtimeId = entry.id.trim();
    if (!isCatalogModel(runtimeId) || unscopedSeenRuntimeIds.has(runtimeId)) continue;
    unscopedSeenRuntimeIds.add(runtimeId);
    unscopedEntries.push(entry);
    added = true;
  }
  if (added) {
    rebuildAllModels();
  }
}

/**
 * Replaces an account's discovered catalog entries. An empty list preserves the
 * account's previous catalog (or leaves an unrefreshed account as `"unknown"`).
 */
export function applyAccountCatalog(accountId: string, entries: readonly CatalogEntry[]): void {
  if (entries.length === 0) return;
  accountCatalogs.set(accountId, [...entries]);
  rebuildAllModels();
}

/** Removes an account's catalog and any runtime denials recorded for it. */
export function removeAccountCatalog(accountId: string): void {
  const hadCatalog = accountCatalogs.delete(accountId);
  deniedModels.delete(accountId);
  if (hadCatalog) {
    rebuildAllModels();
  }
}

/** Records a temporary runtime denial for `(accountId, runtimeModel)` until `expiresAt`. */
export function denyModel(accountId: string, runtimeModel: string, expiresAt: number): void {
  const modelId = runtimeModel.trim();
  let accountDenials = deniedModels.get(accountId);
  if (!accountDenials) {
    accountDenials = new Map<string, number>();
    deniedModels.set(accountId, accountDenials);
  }
  accountDenials.set(modelId, expiresAt);
}

/** Clears all runtime denials recorded for `accountId`. */
export function clearDeniedModels(accountId: string): void {
  deniedModels.delete(accountId);
}

/**
 * Checks whether `(accountId, runtimeModel)` has an active runtime denial at `now`,
 * lazily pruning expired entries (`expiresAt <= now`).
 */
function isRuntimeDenied(accountId: string, runtimeModel: string, now: number): boolean {
  const modelId = runtimeModel.trim();
  const accountDenials = deniedModels.get(accountId);
  if (!accountDenials) return false;
  const expiresAt = accountDenials.get(modelId);
  if (expiresAt === undefined) return false;
  if (expiresAt > now) return true;
  accountDenials.delete(modelId);
  if (accountDenials.size === 0) {
    deniedModels.delete(accountId);
  }
  return false;
}

/**
 * Checks whether `accountId` can serve `runtimeModel` at timestamp `now`.
 * Active denials override catalog confirmation and expired denials (`expiresAt <= now`)
 * are pruned lazily to restore the underlying catalog access state.
 */
export function getModelAccess(
  accountId: string,
  runtimeModel: string,
  now: number = Date.now(),
): ModelAccess {
  const modelId = runtimeModel.trim();
  if (isRuntimeDenied(accountId, modelId, now)) return "denied";

  const entries = accountCatalogs.get(accountId);
  if (entries === undefined) return "unknown";

  return entries.some((entry) => {
    const id = entry.id.trim();
    return isCatalogModel(id) && id === modelId;
  })
    ? "confirmed"
    : "denied";
}

export function getPublicModels(
  activeAccountIds?: ReadonlySet<string>,
  now: number = Date.now(),
): readonly CatalogModel[] {
  if (activeAccountIds === undefined) {
    return [...allModels.values()];
  }

  const entries: CatalogEntry[] = [...unscopedEntries];
  for (const accountId of activeAccountIds) {
    const accountEntries = accountCatalogs.get(accountId);
    if (accountEntries) {
      entries.push(...accountEntries);
    }
  }

  const models = [...buildModels(entries).values()];
  if (activeAccountIds.size === 0) return models;

  const ids = [...activeAccountIds];
  return models.filter((model) =>
    model.variants.some((variant) => {
      const isUnscoped = unscopedSeenRuntimeIds.has(variant.runtimeId);
      return ids.some((id) =>
        isUnscoped
          ? !isRuntimeDenied(id, variant.runtimeId, now)
          : getModelAccess(id, variant.runtimeId, now) !== "denied",
      );
    }),
  );
}

function findModelAndVariant(
  runtimeId: string,
): { model: CatalogModel; variant: CatalogVariant } | undefined {
  return allVariantsIndex.get(runtimeId);
}

/**
 * The runtime id to send for a public id at a given effort (spec D5, D6).
 *
 * Nearest degree to what the effort asks, ties going **down** so a request is never
 * silently promoted to a more expensive model; among variants that are equally near, the
 * one whose suffix matches the effort name wins, then the lower degree, then the
 * lexicographically first id. A group with one variant returns it for every effort, which
 * is what makes `claude-opus-4-6` reach `claude-opus-4-6-thinking`.
 */
export function resolveRuntimeModel(
  publicId: string,
  effort: ReasoningEffort,
  activeAccountIds?: ReadonlySet<string>,
  now?: number,
): string {
  const model =
    activeAccountIds === undefined
      ? allModels.get(publicId)
      : getPublicModels(activeAccountIds, now).find((candidate) => candidate.id === publicId);
  if (!model || model.variants.length === 0) return publicId;
  const [only] = model.variants;
  if (model.variants.length === 1 && only) return only.runtimeId;

  const variants = [...model.variants].sort((left, right) =>
    left.runtimeId.localeCompare(right.runtimeId),
  );
  const requested = TARGET_DEGREE[effort];
  const target =
    requested < 0 ? Math.min(...variants.map((variant) => variant.degree)) : requested;

  let nearest = Number.POSITIVE_INFINITY;
  for (const variant of variants) {
    nearest = Math.min(nearest, Math.abs(variant.degree - target));
  }
  const candidates = variants.filter((variant) => Math.abs(variant.degree - target) === nearest);

  const byName = candidates.find((variant) => variant.suffix === effort);
  if (byName) return byName.runtimeId;

  const lowest = Math.min(...candidates.map((variant) => variant.degree));
  const tied = candidates.filter((variant) => variant.degree === lowest);
  const [chosen] = tied;
  return (chosen ?? variants[0])?.runtimeId ?? publicId;
}

/**
 * The thinking levels the backend accepts, in its own spelling (protojson drops the
 * `THINKING_LEVEL_` prefix, so the wire value is `HIGH`, not `THINKING_LEVEL_HIGH`).
 */
export type ThinkingLevel = "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | "XHIGH" | "MODEL_DEFAULT";

/**
 * Variant degree -> wire level. Measured 2026-11-09: the installed client sends
 * `thinkingLevel: "HIGH"` for `gemini-3.8-flash-high`, whose variant degree is 4 here. The
 * catalog's numeric `thinkingLevel` is *not* the enum ordinal (that model reports 3 while
 * the client sends HIGH), so the degree ladder is what maps, and an unknown degree falls
 * back to `MODEL_DEFAULT` rather than guessing.
 */
const LEVEL_BY_DEGREE: Record<number, ThinkingLevel> = {
  0: "MINIMAL",
  1: "LOW",
  3: "MEDIUM",
  4: "HIGH",
  5: "XHIGH",
};

const LEVEL_BY_EFFORT: Record<Exclude<ReasoningEffort, "off">, ThinkingLevel> = {
  minimal: "MINIMAL",
  low: "LOW",
  medium: "MEDIUM",
  high: "HIGH",
  xhigh: "XHIGH",
};

export interface ThinkingConfig {
  includeThoughts: boolean;
  thinkingLevel?: ThinkingLevel;
  /** Only for legacy degree-2 variants with an explicit positive catalog budget. */
  thinkingBudget?: number;
}

/** The catalog's own thinking setting, with `off` still forcing thinking away. */
export function getThinkingConfig(runtimeId: string, effort: ReasoningEffort): ThinkingConfig {
  if (effort === "off") return { includeThoughts: false };
  const match = findModelAndVariant(runtimeId);
  if (!match || !match.variant.supportsThinking) return { includeThoughts: false };
  const { model, variant } = match;
  const level = LEVEL_BY_DEGREE[variant.degree];
  if (level !== undefined) {
    return { includeThoughts: true, thinkingLevel: level };
  }
  if (variant.thinkingBudget > 0) {
    return { includeThoughts: true, thinkingBudget: variant.thinkingBudget };
  }
  let effortLevel = LEVEL_BY_EFFORT[effort];
  if (effort === "xhigh" && !getSupportedEfforts(model)?.includes("xhigh")) {
    effortLevel = "HIGH";
  }
  return { includeThoughts: true, thinkingLevel: effortLevel };
}

/** The backend's model enum for a runtime id, as `labels.model_enum` expects it. */
export function getModelEnum(runtimeId: string): string | null {
  return findModelAndVariant(runtimeId)?.variant.backendEnum ?? null;
}

export function getMaxOutputTokens(runtimeId: string): number {
  const match = findModelAndVariant(runtimeId);
  if (!match || match.variant.maxOutputTokens <= 0) return FALLBACK_MAX_OUTPUT_TOKENS;
  return match.variant.maxOutputTokens;
}

/**
 * Resolves the reasoning effort levels supported by a model.
 * Returns undefined when thinking is not supported by any variant.
 */
export function getSupportedEfforts(model: CatalogModel): string[] | undefined {
  const supportsThinking = model.variants.some((v) => v.supportsThinking);
  if (!supportsThinking) return undefined;

  const explicitEfforts = new Set<string>();
  for (const v of model.variants) {
    if (v.effortSuffix === "low") explicitEfforts.add("low");
    if (v.effortSuffix === "medium") explicitEfforts.add("medium");
    if (v.effortSuffix === "high") explicitEfforts.add("high");
    if (v.effortSuffix === "extra-high" || v.effortSuffix === "xhigh") explicitEfforts.add("xhigh");
  }

  if (explicitEfforts.size > 1) {
    const order = ["low", "medium", "high", "xhigh"];
    return order.filter((e) => explicitEfforts.has(e));
  }

  const id = model.id.toLowerCase();
  if (id.startsWith("gemini-")) {
    return ["low", "medium", "high"];
  }
  if (id.includes("opus") || id.startsWith("gpt-5") || id.startsWith("gpt-6")) {
    return ["low", "medium", "high", "xhigh"];
  }
  return ["low", "medium", "high"];
}

export function resetRegistryForTests(): void {
  unscopedEntries = [];
  unscopedSeenRuntimeIds.clear();
  accountCatalogs = new Map<string, CatalogEntry[]>();
  deniedModels = new Map<string, Map<string, number>>();
  allModels = new Map<string, CatalogModel>();
  allVariantsIndex = new Map<string, { model: CatalogModel; variant: CatalogVariant }>();
}
