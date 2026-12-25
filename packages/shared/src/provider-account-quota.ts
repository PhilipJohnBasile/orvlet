// Quota-aware account choice (row 3073, specs/provider-account-switcher.md "Start on the account with the most quota").
// Pure: picks among a provider's saved accounts using only the rate-limit values the provider itself reported
// (specs/rate-limits-and-reset.md). Nothing is estimated or counted locally, and an account with no report is not guessed.
import { z } from "zod";
import type { ProviderRateLimitSnapshot } from "./provider-rate-limits.js";

/** `active` (default): new tasks follow the provider's active account. `most-quota`: pick by remaining quota. */
export const providerAccountPolicySchema = z.enum(["active", "most-quota"]);
export type ProviderAccountPolicy = z.infer<typeof providerAccountPolicySchema>;

export interface QuotaAccountCandidate {
  id: string;
  name: string;
  /** The opaque saved-credential reference the account's requests are bound to (never a key). */
  credentialRef?: string;
}

export interface QuotaAccountScore {
  accountId: string;
  /** Remaining share of the tightest reported window, 0..1; null when the account has no usable report. */
  remainingFraction: number | null;
  /** Why the score is what it is (shown to the user). */
  note: string;
}

export interface QuotaAccountChoice {
  accountId: string;
  accountName: string;
  remainingFraction: number;
  reason: string;
  scores: QuotaAccountScore[];
}

function scoreSnapshot(snapshot: ProviderRateLimitSnapshot | undefined, nowMs: number): { fraction: number | null; note: string } {
  if (!snapshot) return { fraction: null, note: "no rate-limit report yet" };
  const retryAt = snapshot.retryAfterAt ? Date.parse(snapshot.retryAfterAt) : Number.NaN;
  if (Number.isFinite(retryAt) && retryAt > nowMs) return { fraction: 0, note: "the provider asked to retry later" };
  let tightest: number | null = null;
  let tightestName = "";
  for (const window of snapshot.windows) {
    if (window.remaining === undefined) continue;
    const resetAt = window.resetAt ? Date.parse(window.resetAt) : Number.NaN;
    // A window whose reset time has passed is full again by the provider's own report.
    const fraction = Number.isFinite(resetAt) && resetAt <= nowMs ? 1 : window.limit && window.limit > 0 ? Math.min(1, window.remaining / window.limit) : window.remaining === 0 ? 0 : null;
    if (fraction === null) continue;
    if (tightest === null || fraction < tightest) {
      tightest = fraction;
      tightestName = window.name;
    }
  }
  if (tightest === null) return { fraction: null, note: "the report has no usable limit and remaining values" };
  return { fraction: tightest, note: `${Math.round(tightest * 100)}% of the ${tightestName} window left` };
}

/**
 * The account with the most remaining quota in its tightest reported window. Accounts without a usable report are
 * not guessed; when none has one the result is null and the caller keeps the active account. A tie keeps the
 * active account when it is among the best.
 */
export function pickAccountWithMostQuota(input: {
  providerId: string;
  candidates: readonly QuotaAccountCandidate[];
  activeAccountId: string | null;
  snapshots: readonly ProviderRateLimitSnapshot[];
  nowMs: number;
}): QuotaAccountChoice | null {
  const scores: QuotaAccountScore[] = input.candidates.map((candidate) => {
    const snapshot = candidate.credentialRef
      ? input.snapshots.find((entry) => entry.providerId === input.providerId && entry.credentialRef === candidate.credentialRef)
      : undefined;
    const scored = scoreSnapshot(snapshot, input.nowMs);
    return { accountId: candidate.id, remainingFraction: scored.fraction, note: scored.note };
  });
  let best: QuotaAccountScore | null = null;
  for (const score of scores) {
    if (score.remainingFraction === null) continue;
    if (!best || score.remainingFraction > (best.remainingFraction ?? -1)) best = score;
    else if (score.remainingFraction === best.remainingFraction && score.accountId === input.activeAccountId) best = score;
  }
  if (!best || best.remainingFraction === null) return null;
  const candidate = input.candidates.find((entry) => entry.id === best.accountId);
  if (!candidate) return null;
  return {
    accountId: candidate.id,
    accountName: candidate.name,
    remainingFraction: best.remainingFraction,
    reason: `Most quota left: ${best.note}.`,
    scores,
  };
}
