import { byLastUseThenId } from "./comparators.js";
import type {
  EligibleCandidate,
  LoadBalanceStrategy,
  SelectionContext,
} from "./types.js";
import type { AccountSnapshot } from "../store.js";

/** Known positive quota first (paid before free-tier, largest remaining), then unknown, then expired zero. */
export class QuotaFirstStrategy implements LoadBalanceStrategy {
  readonly name = "quota-first";

  rank(candidates: readonly EligibleCandidate[], _ctx: SelectionContext): AccountSnapshot[] {
    const byQuotaDesc = (left: EligibleCandidate, right: EligibleCandidate): number => {
      const byQuota = (right.quota ?? 0) - (left.quota ?? 0);
      return byQuota !== 0 ? byQuota : byLastUseThenId(left, right);
    };
    const paidPositive = candidates
      .filter(
        (candidate) =>
          candidate.account.paidTierId !== "free-tier" && candidate.quota !== null && candidate.quota > 0,
      )
      .sort(byQuotaDesc);
    const freePositive = candidates
      .filter(
        (candidate) =>
          candidate.account.paidTierId === "free-tier" && candidate.quota !== null && candidate.quota > 0,
      )
      .sort(byQuotaDesc);
    const unknown = candidates.filter((candidate) => candidate.quota === null);
    const expiredZero = candidates.filter((candidate) => candidate.quota !== null && candidate.quota <= 0);
    unknown.sort(byLastUseThenId);
    expiredZero.sort(byLastUseThenId);
    return [...paidPositive, ...freePositive, ...unknown, ...expiredZero].map(
      (candidate) => candidate.account,
    );
  }
}
