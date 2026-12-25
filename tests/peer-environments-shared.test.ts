// Run with: pnpm exec tsx --test tests/peer-environments-shared.test.ts
// Pure rules of specs/peer-environments.md: scopes, route edits and learning, recheck policy, link and
// placement decisions, usage aggregation, and the network-change / resume / once-a-minute triggers.
import assert from "node:assert/strict";
import test from "node:test";
import {
  addRoute,
  aggregateUsage,
  canEditGroupedSettings,
  choosePlacement,
  decideLinkWork,
  decidePeerSourceControlAccess,
  decideSourceControlRoute,
  describeGrant,
  ENVIRONMENT_SCOPES,
  learnRoutes,
  LINK_ACCESS_SCOPES,
  linkState,
  LINK_LIFETIME_MS,
  mayRecheckRoutes,
  moveRoute,
  networkSignature,
  parseEnvironmentAddress,
  removeRoute,
  requiredSourceControlScope,
  resolveRequestedGrant,
  serverPermittedSourceControlLevel,
  sourceControlActionKind,
  type EnvironmentRoute,
} from "../packages/shared/src/peer-environments.ts";
import { PeerNetworkWatcher } from "../packages/desktop/src/main/peerEnvironments/peerNetworkWatcher.ts";

const route = (id: string, host: string, extra: Partial<EnvironmentRoute> = {}): EnvironmentRoute => ({ id, kind: "lan", host, port: 47831, source: "manual", ...extra });

test("scopes: repeated scopes replace the default, none grants all and says so, unknown names are errors", () => {
  assert.equal(ENVIRONMENT_SCOPES.length, 16);
  const all = resolveRequestedGrant(undefined);
  assert.equal(all.grantsEverything, true);
  assert.equal(all.includesAccessManagement, true);
  const narrow = resolveRequestedGrant(["orchestration:read", "orchestration:read", "diagnostics:read"]);
  assert.deepEqual(narrow.scopes, ["orchestration:read", "diagnostics:read"]);
  assert.equal(narrow.includesAccessManagement, false);
  assert.equal(narrow.canActWithAnyPermission, false);
  assert.equal(describeGrant(["terminal:operate"]).canActWithAnyPermission, true, "terminal:operate can mint any scope");
  assert.equal(describeGrant(["orchestration:operate"]).canActWithAnyPermission, true, "orchestration:operate can mint any scope");
  assert.throws(() => resolveRequestedGrant(["nope"]), /Unknown scope/u);
  assert.equal(canEditGroupedSettings([["orchestration:operate"], ["orchestration:operate", "x"]]), true);
  assert.equal(canEditGroupedSettings([["orchestration:operate"], ["orchestration:read"]]), false, "every member must grant operate");
});

test("routes: reorder, remove, and learned routes follow the host and cannot be removed alone", () => {
  let routes = [route("a", "10.0.0.5", { kind: "ssh" }), route("b", "100.64.0.9", { kind: "tailscale" })];
  let moved = moveRoute(routes, "b", -1);
  assert.ok(moved.ok);
  assert.deepEqual(moved.routes.map((entry) => entry.id), ["b", "a"]);
  let n = 0;
  routes = learnRoutes(routes, "a", [{ kind: "lan", host: "192.168.1.20", port: 47831 }], () => `learned-${++n}`);
  assert.deepEqual(routes.map((entry) => entry.id), ["a", "learned-1", "b"], "learned after the route that taught it");
  const refused = removeRoute(routes, "learned-1");
  assert.equal(refused.ok, false, "a learned route cannot be removed on its own");
  // The host's address changes: the old learned route goes, the new one appears.
  routes = learnRoutes(routes, "a", [{ kind: "lan", host: "192.168.1.77", port: 47831 }], () => `learned-${++n}`);
  assert.deepEqual(routes.filter((entry) => entry.source === "learned").map((entry) => entry.host), ["192.168.1.77"]);
  // Removing the teacher removes what it taught; the last manual route stays.
  const removed = removeRoute(routes, "a");
  assert.ok(removed.ok);
  assert.deepEqual(removed.routes.map((entry) => entry.id), ["b"]);
  assert.equal(removeRoute(removed.routes, "b").ok, false);
  assert.equal(addRoute(routes, route("dup", "10.0.0.5")).ok, false, "the same address twice is refused");
});

test("recheck policy: events run at once, the periodic check at most once a minute", () => {
  assert.equal(mayRecheckRoutes("network-change", 1000, 999), true);
  assert.equal(mayRecheckRoutes("resume", 1000, 999), true);
  assert.equal(mayRecheckRoutes("timer", 30_000, 1000), false);
  assert.equal(mayRecheckRoutes("timer", 61_001, 1000), true);
  assert.equal(networkSignature({ en0: [{ address: "1.2.3.4" }], lo0: [{ address: "127.0.0.1", internal: true }] }), "en0=1.2.3.4");
});

test("watcher: a changed interface set is a network change; resume events within five seconds are one", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let clock = 100_000;
  let interfaces: Record<string, Array<{ address: string }>> = { en0: [{ address: "10.0.0.2" }] };
  const events: string[] = [];
  const watcher = new PeerNetworkWatcher({ interfaces: () => interfaces, now: () => clock, onEvent: async (reason) => void events.push(reason) });
  watcher.start();
  t.mock.timers.tick(10_000);
  assert.deepEqual(events, [], "no change, no event");
  interfaces = { en0: [{ address: "192.168.1.9" }] };
  t.mock.timers.tick(10_000);
  assert.deepEqual(events, ["network-change"]);
  t.mock.timers.tick(40_000);
  assert.equal(events.filter((reason) => reason === "timer").length, 1, "the periodic check fires once a minute");
  await watcher.noteResume();
  clock += 1000;
  await watcher.noteResume();
  clock += 6000;
  await watcher.noteResume();
  assert.equal(events.filter((reason) => reason === "resume").length, 2);
  watcher.stop();
});

test("links: access ceiling, Labs, expiry, own-thread rule", () => {
  const base = { labsEnabled: true, state: "active" as const, access: "limited" as const, intent: "start" as const };
  assert.deepEqual(decideLinkWork(base), { allowed: true, runSetupScripts: false, mayChangeAnyThread: false });
  assert.equal(decideLinkWork({ ...base, intent: "change" }).allowed, false);
  assert.equal(decideLinkWork({ ...base, intent: "change", threadStartedByLink: true }).allowed, true);
  assert.equal(decideLinkWork({ ...base, labsEnabled: false }).allowed, false);
  assert.equal(decideLinkWork({ ...base, access: "read" }).allowed, false);
  assert.equal(decideLinkWork({ ...base, access: "full", intent: "change" }).allowed, true);
  assert.equal(linkState({ createdAt: 0 }, LINK_LIFETIME_MS - 1), "active");
  assert.equal(linkState({ createdAt: 0 }, LINK_LIFETIME_MS), "expired");
  assert.equal(linkState({ createdAt: 0, revokedAt: 5 }, 10), "revoked");
});

test("placement, usage and source-control rules", () => {
  const machine = (environmentId: string, cpuLoad: number | null, preference = "normal" as const) => ({ environmentId, preference, cpuLoad, memoryUsed: cpuLoad, reachable: true });
  assert.equal(choosePlacement([machine("a", 0.2)]).kind, "manual", "needs two or more machines");
  assert.equal(choosePlacement([machine("a", 0.9), machine("b", 0.95)]).kind, "manual", "all full");
  assert.equal(choosePlacement([machine("a", null), machine("b", 0.1)]).kind, "manual", "a failed check is not guessed");
  const preferred = choosePlacement([machine("a", 0.1), machine("b", 0.5, "prefer" as never)]);
  assert.ok(preferred.kind === "auto" && preferred.environmentId === "b");
  const usage = aggregateUsage(
    [
      { environmentId: "a", name: "A", status: "ready", tokens: 10, costUsd: 1, historyKey: "shared" },
      { environmentId: "b", name: "B", status: "ready", tokens: 10, costUsd: 1, historyKey: "shared" },
      { environmentId: "c", name: "C", status: "scanning" },
    ],
    null,
  );
  assert.equal(usage.tokens, 10, "an account sharing a history directory counts once");
  assert.deepEqual(usage.scanning, ["c"]);
  assert.equal(usage.complete, false);
  const input = { originalLevel: "act" as const, answeringLevel: "act" as const, action: "act" as const, verifiedAt: 1000, answeringReachable: true, now: 2000 };
  assert.equal(decideSourceControlRoute(input).allowed, true);
  assert.equal(decideSourceControlRoute({ ...input, answeringLevel: "read" }).allowed, false);
  assert.equal(decideSourceControlRoute({ ...input, originalLevel: "off" }).allowed, false);
  assert.equal(decideSourceControlRoute({ ...input, permittedOriginalLevel: "read" }).allowed, false, "server ceiling blocks forged originalLevel escalation");
  assert.equal(decideSourceControlRoute({ ...input, action: "read", permittedOriginalLevel: "off" }).allowed, false);
  assert.equal(decideSourceControlRoute({ ...input, answeringReachable: false, now: 1000 + 10 * 60_000 }).allowed, true, "ten minutes of grace");
  assert.equal(decideSourceControlRoute({ ...input, answeringReachable: false, now: 1000 + 10 * 60_000 + 1 }).allowed, false);
});

test("source-control server-side peer policy: enforces Labs, link identity, scopes and ceiling without trusting originalLevel", () => {
  assert.equal(sourceControlActionKind("pr-view"), "read");
  assert.equal(sourceControlActionKind("pr-comment"), "act");
  assert.equal(requiredSourceControlScope("pr-view"), "orchestration:read");
  assert.equal(requiredSourceControlScope("pr-comment"), "source-control:write");
  assert.ok(LINK_ACCESS_SCOPES.full.includes("source-control:write"));
  assert.ok(!LINK_ACCESS_SCOPES.limited.includes("source-control:write"));
  assert.ok(!LINK_ACCESS_SCOPES.read.includes("source-control:write"));

  assert.equal(serverPermittedSourceControlLevel({ linkAccess: "read", scopes: ["orchestration:read"] }), "read");
  assert.equal(serverPermittedSourceControlLevel({ linkAccess: "read", scopes: ["orchestration:read", "source-control:write"] }), "read", "read link ceiling cannot be bypassed by extra scope");
  assert.equal(serverPermittedSourceControlLevel({ linkAccess: "limited", scopes: ["orchestration:read", "source-control:write"] }), "read");
  assert.equal(serverPermittedSourceControlLevel({ linkAccess: "full", scopes: ["orchestration:read"] }), "read", "full link without source-control:write stays read-only");
  assert.equal(serverPermittedSourceControlLevel({ linkAccess: "full", scopes: LINK_ACCESS_SCOPES.full }), "act");
  assert.equal(serverPermittedSourceControlLevel({ linkAccess: "full", scopes: ["diagnostics:read"] }), "off");

  const activeFull = {
    labsEnabled: true,
    link: { access: "full" as const, state: "active" as const },
    scopes: LINK_ACCESS_SCOPES.full,
    action: "act" as const,
    requestedOriginalLevel: "act" as const,
  };
  assert.deepEqual(decidePeerSourceControlAccess(activeFull), { allowed: true, permittedLevel: "act", effectiveOriginalLevel: "act" });
  assert.deepEqual(decidePeerSourceControlAccess({ ...activeFull, requestedOriginalLevel: "read" }), { allowed: true, permittedLevel: "act", effectiveOriginalLevel: "read" });
  assert.equal(decidePeerSourceControlAccess({ ...activeFull, labsEnabled: false }).allowed, false);
  const labsOff = decidePeerSourceControlAccess({ ...activeFull, labsEnabled: false });
  assert.equal(!labsOff.allowed && labsOff.deniedCode, "links-disabled");
  const unlinked = decidePeerSourceControlAccess({ ...activeFull, link: null });
  assert.equal(!unlinked.allowed && unlinked.deniedCode, "not-linked");
  const expired = decidePeerSourceControlAccess({ ...activeFull, link: { access: "full", state: "expired" } });
  assert.equal(!expired.allowed && expired.deniedCode, "link-expired");
  const missingScope = decidePeerSourceControlAccess({ ...activeFull, scopes: ["orchestration:read"] });
  assert.equal(!missingScope.allowed && missingScope.deniedCode, "insufficient-scope");
  const forgedReadLink = decidePeerSourceControlAccess({
    ...activeFull,
    link: { access: "read", state: "active" },
    scopes: ["orchestration:read", "source-control:write"],
  });
  assert.equal(!forgedReadLink.allowed && forgedReadLink.deniedCode, "insufficient-link-access");
  const clampedReadView = decidePeerSourceControlAccess({
    ...activeFull,
    link: { access: "read", state: "active" },
    scopes: LINK_ACCESS_SCOPES.read,
    action: "read",
    requestedOriginalLevel: "act",
  });
  assert.deepEqual(clampedReadView, { allowed: true, permittedLevel: "read", effectiveOriginalLevel: "read" });
});

test("address parsing: link with fingerprint, host:port, IPv6 and defaults", () => {
  const fp = "ab".repeat(32);
  assert.deepEqual(parseEnvironmentAddress(`https://192.168.1.20:47831/#fp=${fp}`), { host: "192.168.1.20", port: 47831, fingerprint: fp });
  assert.deepEqual(parseEnvironmentAddress("100.64.0.9:5000"), { host: "100.64.0.9", port: 5000 });
  assert.deepEqual(parseEnvironmentAddress("[fd7a:115c:a1e0::1]:47831"), { host: "fd7a:115c:a1e0::1", port: 47831 });
  assert.ok("error" in parseEnvironmentAddress("https://host:99999"));
});
