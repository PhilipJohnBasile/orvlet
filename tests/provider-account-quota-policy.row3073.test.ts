// Run with: pnpm exec tsx --test tests/provider-account-quota-policy.row3073.test.ts
// Row 3073 (specs/provider-account-switcher.md "Start on the account with the most quota"): the pure choice from
// provider-reported rate limits, and the Host policy that decides once per task, never overrides a pin and never
// switches a running task. Real files; the rate-limit records are the shapes the agent captures.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pickAccountWithMostQuota, type QuotaAccountCandidate } from "../packages/shared/src/index.ts";
import type { ProviderRateLimitSnapshot } from "../packages/shared/src/provider-rate-limits.ts";
import { createTaskAccountQuotaPolicy } from "../packages/services/src/model-provider/taskAccountQuotaPolicy.ts";

const accounts: QuotaAccountCandidate[] = [
  { id: "a-000000000001", name: "Work", credentialRef: "cred-work" },
  { id: "a-000000000002", name: "Personal", credentialRef: "cred-personal" },
];
const NOW = Date.parse("2026-11-05T12:00:00Z");
const snapshot = (credentialRef: string, remaining: number, limit = 1000, extra: Partial<ProviderRateLimitSnapshot> = {}): ProviderRateLimitSnapshot => ({
  providerId: "p", credentialRef, observedAt: "2026-11-05T11:59:00Z", httpStatus: 200, windows: [{ name: "requests", limit, remaining }], ...extra,
});

test("the account with the most remaining share of its tightest window wins; unknown accounts are not guessed", () => {
  const pick = (snapshots: ProviderRateLimitSnapshot[], activeAccountId: string | null = accounts[0]!.id) =>
    pickAccountWithMostQuota({ providerId: "p", candidates: accounts, activeAccountId, snapshots, nowMs: NOW });
  assert.equal(pick([snapshot("cred-work", 100), snapshot("cred-personal", 900)])?.accountName, "Personal");
  assert.equal(pick([snapshot("cred-work", 900), snapshot("cred-personal", 100)])?.accountName, "Work");
  assert.equal(pick([snapshot("cred-work", 500), snapshot("cred-personal", 500)], accounts[1]!.id)?.accountName, "Personal", "a tie keeps the active account");
  assert.equal(pick([]), null, "no report for any account: no guess");
  assert.equal(pick([snapshot("cred-personal", 10)])?.accountName, "Personal", "only a known account can be chosen");
  const tight = snapshot("cred-work", 900, 1000, { windows: [{ name: "requests", limit: 1000, remaining: 900 }, { name: "tokens", limit: 1000, remaining: 50 }] });
  assert.equal(pick([tight, snapshot("cred-personal", 400)])?.accountName, "Personal", "the tightest window decides");
  const reset = snapshot("cred-work", 0, 1000, { windows: [{ name: "requests", limit: 1000, remaining: 0, resetAt: "2026-11-05T11:00:00Z" }] });
  assert.equal(pick([reset, snapshot("cred-personal", 400)])?.accountName, "Work", "a window whose reset passed is full again");
  const throttled = snapshot("cred-personal", 990, 1000, { httpStatus: 429, retryAfterAt: "2026-11-05T12:05:00Z" });
  assert.equal(pick([snapshot("cred-work", 100), throttled])?.accountName, "Work", "a pending retry time scores zero");
});

test("the Host policy decides once per task, defers to a pin's owner, and a later report never moves the task", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-quota-policy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "policy.json");
  let policy: "active" | "most-quota" | undefined = "most-quota";
  let snapshots: ProviderRateLimitSnapshot[] = [snapshot("cred-work", 100), snapshot("cred-personal", 900)];
  const decided: string[] = [];
  const make = () =>
    createTaskAccountQuotaPolicy({
      file,
      policy: async () => policy,
      accounts: async () => ({ activeId: accounts[0]!.id, entries: accounts }),
      snapshots: async () => snapshots,
      onDecision: (scope) => decided.push(scope.taskId),
      now: () => NOW,
    });
  const quota = make();
  const scope = { taskId: "t1", workspacePath: "/w", providerId: "p" };
  assert.equal(await quota.read(scope), null, "reading never decides");
  const first = await quota.resolve(scope);
  assert.equal(first?.accountId, accounts[1]!.id);
  snapshots = [snapshot("cred-work", 990), snapshot("cred-personal", 10)];
  assert.equal((await quota.resolve(scope))?.accountId, accounts[1]!.id, "the running task keeps its account");
  assert.equal((await quota.resolve({ ...scope, taskId: "t2" }))?.accountId, accounts[0]!.id, "a new task picks from the new reports");
  assert.deepEqual(decided, ["t1", "t2"]);
  assert.equal((await make().read(scope))?.accountId, accounts[1]!.id, "the decision survives a restart");
  assert.equal(JSON.parse(await readFile(file, "utf8")).decisions[`/w\u0000t1\u0000p`].accountId, accounts[1]!.id);
  assert.doesNotMatch(await readFile(file, "utf8"), /cred-|sk-/u, "no credential reference or key is stored");
  policy = "active";
  assert.equal(await quota.resolve({ ...scope, taskId: "t3" }), null, "policy off: new tasks follow the active account");
  policy = "most-quota";
  snapshots = [];
  assert.equal(await make().resolve({ ...scope, taskId: "t4" }), null, "no report ever seen: the active account, no guess");
  assert.equal(await make().resolve({ ...scope, workspacePath: "/other", providerId: "p", taskId: "t1" }).then((d) => d?.accountId ?? null), null, "another workspace's task id is not merged");
});

test("reversal: A limited then A recovered moves new tasks back to A, even when the agent forgets A's old report", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-quota-reversal-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let snapshots: ProviderRateLimitSnapshot[] = [snapshot("cred-work", 100, 1000, { observedAt: "2026-11-05T11:00:00Z" }), snapshot("cred-personal", 900, 1000, { observedAt: "2026-11-05T11:00:00Z" })];
  const quota = createTaskAccountQuotaPolicy({
    file: join(dir, "policy.json"),
    policy: async () => "most-quota",
    accounts: async () => ({ activeId: accounts[1]!.id, entries: accounts }),
    snapshots: async () => snapshots,
    now: () => NOW,
  });
  const scope = { workspacePath: "/w", providerId: "p" };
  assert.equal((await quota.resolve({ ...scope, taskId: "a1" }))?.accountId, accounts[1]!.id, "A is limited: Personal wins");
  // Personal answers again and is now nearly empty; the agent process no longer holds Work's report.
  snapshots = [snapshot("cred-personal", 10, 1000, { observedAt: "2026-11-05T11:30:00Z" })];
  assert.equal((await quota.resolve({ ...scope, taskId: "a2" }))?.accountId, accounts[0]!.id, "Work's last report (10%) beats Personal's 1%");
  // Work recovers and reports it.
  snapshots = [snapshot("cred-work", 990, 1000, { observedAt: "2026-11-05T11:45:00Z" }), snapshot("cred-personal", 10, 1000, { observedAt: "2026-11-05T11:30:00Z" })];
  assert.equal((await quota.resolve({ ...scope, taskId: "a3" }))?.accountId, accounts[0]!.id, "a recovered Work wins");
});
