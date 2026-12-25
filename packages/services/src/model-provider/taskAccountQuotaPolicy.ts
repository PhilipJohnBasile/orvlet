// Quota-aware account choice for a new task (row 3073, specs/provider-account-switcher.md). The Host decides once, at the
// task's first request, from the rate-limit values the provider reported for each account (specs/rate-limits-and-reset.md),
// and stores the decision outside the task index so the task keeps that account for as long as it runs. A pin the user
// chose always wins; nothing here writes a pin or touches a key.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { pickAccountWithMostQuota, type ProviderAccountPolicy, type QuotaAccountCandidate } from "@orvlet/shared";
import type { ProviderRateLimitSnapshot } from "@orvlet/shared/provider-rate-limits";

export interface TaskAccountScope {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  providerId: string;
}

export interface QuotaPolicyDecision {
  accountId: string;
  reason: string;
  decidedAt: string;
}

export interface TaskAccountQuotaPolicy {
  /** The account for a request: the stored decision, or a new one when the policy is on and the task has none. */
  resolve(scope: TaskAccountScope): Promise<QuotaPolicyDecision | null>;
  /** The stored decision only; never decides. */
  read(scope: TaskAccountScope): Promise<QuotaPolicyDecision | null>;
}

const MAX_DECISIONS = 2000;
const keyOf = (scope: TaskAccountScope) => `${scope.workspaceIdentity?.trim() || scope.workspacePath}\u0000${scope.taskId}\u0000${scope.providerId}`;

export function createTaskAccountQuotaPolicy(options: {
  file: string;
  policy: () => Promise<ProviderAccountPolicy | undefined>;
  /** The provider's accounts in this Host's provider file, with the credential references requests are bound to. */
  accounts: (providerId: string) => Promise<{ activeId: string; entries: QuotaAccountCandidate[] } | null>;
  /** The rate-limit records of the agent that owns the workspace; empty when it is not running. */
  snapshots: (scope: TaskAccountScope) => Promise<readonly ProviderRateLimitSnapshot[]>;
  /** Called after a new decision so open views re-read the task's account. */
  onDecision?: (scope: TaskAccountScope) => void;
  now?: () => number;
}): TaskAccountQuotaPolicy {
  const now = options.now ?? (() => Date.now());
  let cache: Record<string, QuotaPolicyDecision> | null = null;
  // The agent keeps each account's latest report in its own process memory, so a restarted or different agent
  // process forgets an account that has not answered lately. The Host keeps the newest report it has seen per
  // provider and account, and merges it into every read, so an account's last report is never lost between tasks.
  const seen = new Map<string, ProviderRateLimitSnapshot>();
  async function mergedSnapshots(scope: TaskAccountScope): Promise<ProviderRateLimitSnapshot[]> {
    const fresh = await options.snapshots(scope).catch(() => [] as readonly ProviderRateLimitSnapshot[]);
    for (const snapshot of fresh) {
      const key = `${snapshot.providerId}\u0000${snapshot.credentialRef ?? ""}`;
      const previous = seen.get(key);
      if (!previous || Date.parse(snapshot.observedAt) >= Date.parse(previous.observedAt)) seen.set(key, snapshot);
    }
    return [...seen.values()];
  }
  let chain: Promise<unknown> = Promise.resolve();

  async function load(): Promise<Record<string, QuotaPolicyDecision>> {
    if (cache) return cache;
    try {
      const parsed = JSON.parse(await readFile(options.file, "utf8")) as { decisions?: Record<string, QuotaPolicyDecision> };
      cache = parsed.decisions && typeof parsed.decisions === "object" ? parsed.decisions : {};
    } catch {
      cache = {};
    }
    return cache;
  }

  async function save(decisions: Record<string, QuotaPolicyDecision>): Promise<void> {
    const keys = Object.keys(decisions);
    if (keys.length > MAX_DECISIONS) {
      for (const key of keys.sort((a, b) => decisions[a]!.decidedAt.localeCompare(decisions[b]!.decidedAt)).slice(0, keys.length - MAX_DECISIONS)) delete decisions[key];
    }
    await mkdir(dirname(options.file), { recursive: true });
    const temporary = `${options.file}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(temporary, `${JSON.stringify({ version: 1, decisions }, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, options.file);
  }

  return {
    async read(scope) {
      return (await load())[keyOf(scope)] ?? null;
    },
    resolve(scope) {
      // Serialized so two near-simultaneous requests of one task cannot decide differently.
      const run = chain.then(async () => {
        const decisions = await load();
        const stored = decisions[keyOf(scope)];
        const accounts = await options.accounts(scope.providerId);
        // A stored decision for an account that was removed is not reused; the request then fails closed as for a removed pin.
        if (stored) return stored;
        if ((await options.policy()) !== "most-quota" || !accounts || accounts.entries.length < 2) return null;
        const choice = pickAccountWithMostQuota({
          providerId: scope.providerId,
          candidates: accounts.entries,
          activeAccountId: accounts.activeId,
          snapshots: await mergedSnapshots(scope),
          nowMs: now(),
        });
        if (!choice) return null;
        const decision: QuotaPolicyDecision = { accountId: choice.accountId, reason: choice.reason, decidedAt: new Date(now()).toISOString() };
        decisions[keyOf(scope)] = decision;
        await save(decisions);
        options.onDecision?.(scope);
        return decision;
      });
      chain = run.catch(() => undefined);
      return run;
    },
  };
}
