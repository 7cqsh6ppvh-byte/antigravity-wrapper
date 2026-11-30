import { WINDOW_LENGTH_MS } from "../../accounts/pacing.js";
import type { QuotaBucket } from "../../accounts/store.js";
import { fetchAvailableModelsWithQuota } from "../quota.js";
import type {
  QuotaFetchContext,
  QuotaFetchResult,
  QuotaFetchStrategy,
  QuotaStrategyName,
} from "./types.js";

function normalizeWindow(
  row: Omit<QuotaBucket, "accountId">,
  isFreeTier?: boolean,
): Omit<QuotaBucket, "accountId"> {
  if (row.window !== "") return row;
  let resolved: "weekly" | "5h" | null = null;
  if (isFreeTier === true) {
    resolved = "weekly";
  } else if (isFreeTier === false) {
    resolved = "5h";
  } else if (
    row.resetAt !== null &&
    Number.isFinite(row.resetAt) &&
    Number.isFinite(row.fetchedAt)
  ) {
    resolved = row.resetAt - row.fetchedAt > (WINDOW_LENGTH_MS["5h"] ?? 18_000_000) ? "weekly" : "5h";
  }
  if (resolved === null) return row;
  return {
    ...row,
    window: resolved,
    displayName:
      row.displayName ??
      (resolved === "weekly" ? "Weekly Limit Remaining" : "Five Hour Limit Remaining"),
  };
}

/** The free-tier reading: `quotaInfo` collapsed to one bucket per family. */
export class CatalogQuotaStrategy implements QuotaFetchStrategy {
  readonly name: QuotaStrategyName = "catalog";

  async fetch(ctx: QuotaFetchContext): Promise<QuotaFetchResult> {
    // The caller already paid for the catalog read; do not fetch it twice.
    if (ctx.catalogQuota) {
      return {
        rows: ctx.catalogQuota.map((row) => normalizeWindow(row, ctx.isFreeTier)),
        failure: null,
      };
    }

    const result = await fetchAvailableModelsWithQuota({
      accessToken: ctx.accessToken,
      projectId: ctx.projectId,
      env: ctx.env,
      fetchImpl: ctx.fetchImpl,
    });
    return {
      rows: result.quota.map((row) => normalizeWindow(row, ctx.isFreeTier)),
      failure: null,
    };
  }
}
