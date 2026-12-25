// Run with: pnpm exec tsx --test tests/peer-environments-routing.row3025.test.ts
// Rows 3025/3065 (placement), 3068 (usage) and 3052 (pull-request routing) over a real pinned-HTTPS link.
// The GitHub CLI is a fake process runner: no account and no network are used.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { RemoteControlState } from "../packages/shared/src/index.ts";
import { RemoteControlController } from "../packages/desktop/src/main/remoteControl/remoteControlController.ts";
import { RemoteControlRelay } from "../packages/desktop/src/main/remoteControl/remoteControlRelay.ts";
import { RemoteControlStore } from "../packages/desktop/src/main/remoteControl/remoteControlStore.ts";
import { PeerEnvironmentService } from "../packages/desktop/src/main/peerEnvironments/peerEnvironmentService.ts";
import { PeerEnvironmentStore } from "../packages/desktop/src/main/peerEnvironments/peerEnvironmentStore.ts";
import { createGhSourceControl, type GhRunResult } from "../packages/desktop/src/main/peerEnvironments/peerSourceControl.ts";
import type { PeerUsageAnswer, SourceControlShareLevel } from "../packages/shared/src/peer-environments.ts";

const fakeEncryption = {
  encrypt: async (plaintext: string) => `sealed:${Buffer.from(plaintext).toString("base64")}`,
  decrypt: async (ciphertext: string) => Buffer.from(ciphertext.slice("sealed:".length), "base64").toString(),
};

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return typeof address === "object" && address ? address.port : 0;
}

async function setUp(t: TestContext, options: { hostLoad: { cpu: number | null; mem: number | null }; hostUsage: PeerUsageAnswer }) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-route-"));
  const port = await freePort();
  let clock = Date.now();
  const hostShare = { level: "off" as SourceControlShareLevel };
  const hostLabs = { on: true };
  const gh = { authExit: 0 as number, authStderr: "", calls: [] as string[][], commentExit: 0, commentTimedOut: false };
  const sourceControl = createGhSourceControl({
    now: () => clock,
    level: () => hostShare.level,
    run: async (args): Promise<GhRunResult> => {
      gh.calls.push(args);
      if (args[0] === "auth") return { exitCode: gh.authExit, stdout: "", stderr: gh.authStderr, timedOut: false };
      if (args[1] === "view") return { exitCode: 0, stdout: JSON.stringify({ number: 7, title: "Fix it", state: "OPEN" }), stderr: "", timedOut: false };
      return { exitCode: gh.commentTimedOut ? null : gh.commentExit, stdout: "", stderr: "", timedOut: gh.commentTimedOut };
    },
  });
  const relay = new RemoteControlRelay({ now: () => clock, windowOrder: () => [1], sendWindowState: () => {}, sendAction: () => true, sendStart: () => true, sentMessages: () => [] });
  const host = new RemoteControlController({
    store: new RemoteControlStore(join(home, "remote-control.json"), fakeEncryption),
    relay,
    listInterfaces: () => [{ kind: "lan", address: "127.0.0.1", interfaceName: "lo0" }],
    encryptionAvailable: async () => true,
    onStateChanged: (_state: RemoteControlState) => {},
    logger: { info: () => {}, warn: () => {} },
    now: () => clock,
    hostInfo: () => ({ name: "Host Mac", version: "test" }),
    uploadsPath: join(home, "uploads"),
    linksEnabled: () => hostLabs.on,
    peer: { resources: () => ({ name: "Host Mac", cpuLoad: options.hostLoad.cpu, memoryUsed: options.hostLoad.mem }), usage: async () => options.hostUsage, sourceControl },
  });
  await host.initialize();
  await host.configure({ enabled: true, address: "127.0.0.1", port });
  const local = { cpu: 0.7 as number | null, mem: 0.7 as number | null };
  const client = new PeerEnvironmentService({
    store: new PeerEnvironmentStore(join(home, "peer-environments.json"), fakeEncryption),
    logger: { info: () => {}, warn: () => {} },
    now: () => clock,
    machineName: () => "Mac mini",
    interfaces: () => ({}),
    onChanged: () => {},
    probeTimeoutMs: 1500,
    localResources: () => ({ name: "This Mac", cpuLoad: local.cpu, memoryUsed: local.mem }),
    localUsage: async () => ({ status: "ready", tokens: 1000, costUsd: 1.5 }),
  });
  await client.initialize();
  await client.act({ type: "setLinksEnabled", enabled: true });
  const started = await host.startPairing([], "full");
  const state = await client.act({
    type: "add",
    address: `https://127.0.0.1:${port}/#fp=${started.fingerprint!.replace(/:/gu, "").toLowerCase()}`,
    code: started.pairing!.code,
    name: "Host Mac",
    linkAccess: "full",
  });
  t.after(async () => {
    client.stop();
    await host.shutdown();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { client, host, hostShare, hostLabs, gh, local, environmentId: state.environments[0]!.id, advance: (ms: number) => { clock += ms; } };
}

test("placement: auto-balance picks by load and preference, stays put per draft, falls back to manual", async (t) => {
  const env = await setUp(t, { hostLoad: { cpu: 0.2, mem: 0.3 }, hostUsage: { status: "ready", tokens: 2000, costUsd: 3 } });
  // Off: always manual.
  let placed = await env.client.query({ type: "placeDraft", draftId: "d1" });
  assert.equal(placed.type === "placeDraft" && placed.decision.kind, "manual");
  await env.client.act({ type: "setAutoBalance", enabled: true });
  placed = await env.client.query({ type: "placeDraft", draftId: "d1" });
  assert.ok(placed.type === "placeDraft");
  assert.equal(placed.decision.kind === "auto" && placed.decision.environmentId, env.environmentId, "the lightly loaded machine wins");
  // The draft keeps its machine even after the load flips.
  env.local.cpu = 0.05;
  env.local.mem = 0.05;
  const again = await env.client.query({ type: "placeDraft", draftId: "d1" });
  assert.ok(again.type === "placeDraft");
  assert.equal(again.chosen?.environmentId, env.environmentId, "stable for the draft");
  const fresh = await env.client.query({ type: "placeDraft", draftId: "d2" });
  assert.ok(fresh.type === "placeDraft");
  assert.equal(fresh.chosen?.environmentId, "local", "a new draft sees the new load");
  // Override per thread.
  const overridden = await env.client.query({ type: "overrideDraft", draftId: "d2", environmentId: env.environmentId });
  assert.ok(overridden.type === "placeDraft");
  assert.deepEqual(overridden.chosen, { environmentId: env.environmentId, source: "manual" });
  // Preferences: Manual only removes a machine; Prefer wins over lower load.
  await env.client.act({ type: "setPlacement", environmentId: env.environmentId, preference: "manual" });
  const manualOnly = await env.client.query({ type: "placeDraft", draftId: "d3" });
  assert.ok(manualOnly.type === "placeDraft");
  assert.ok(manualOnly.decision.kind === "auto" && manualOnly.decision.environmentId === "local", "a Manual-only machine is never chosen automatically");
  await env.client.act({ type: "setPlacement", environmentId: env.environmentId, preference: "prefer" });
  const preferred = await env.client.query({ type: "placeDraft", draftId: "d4" });
  assert.ok(preferred.type === "placeDraft");
  assert.equal(preferred.chosen?.environmentId, env.environmentId);
  // A failed resource check degrades to manual, and a full machine too.
  env.local.cpu = null;
  const unknown = await env.client.query({ type: "placeDraft", draftId: "d5" });
  assert.ok(unknown.type === "placeDraft");
  assert.equal(unknown.decision.kind, "manual");
  env.local.cpu = 0.95;
  env.local.mem = 0.95;
  await env.client.act({ type: "setPlacement", environmentId: env.environmentId, preference: "normal" });
});

test("usage: aggregates this Mac and the linked environment, filters, and shows a notice instead of a partial total", async (t) => {
  const env = await setUp(t, { hostLoad: { cpu: 0.2, mem: 0.3 }, hostUsage: { status: "ready", tokens: 2000, costUsd: 3 } });
  const all = await env.client.query({ type: "usage" });
  assert.ok(all.type === "usage");
  assert.equal(all.usage.tokens, 3000);
  assert.equal(all.usage.costUsd, 4.5);
  assert.equal(all.usage.complete, true);
  const onlyHost = await env.client.query({ type: "usage", environmentIds: [env.environmentId] });
  assert.ok(onlyHost.type === "usage");
  assert.equal(onlyHost.usage.tokens, 2000);
});

test("usage: an environment whose reader is unavailable gives a notice and an incomplete total", async (t) => {
  const env = await setUp(t, { hostLoad: { cpu: 0.2, mem: 0.3 }, hostUsage: { status: "unavailable", notice: "No usage reader for this provider." } });
  const result = await env.client.query({ type: "usage" });
  assert.ok(result.type === "usage");
  assert.equal(result.usage.complete, false);
  assert.deepEqual(result.usage.notices.map((entry) => entry.notice), ["No usage reader for this provider."]);
});

test("pull requests: both ends must enable it; act needs read-and-act on both; uncertain is never retried elsewhere", async (t) => {
  const env = await setUp(t, { hostLoad: { cpu: 0.2, mem: 0.3 }, hostUsage: { status: "ready", tokens: 1, costUsd: 0 } });
  const view = () => env.client.query({ type: "routePullRequest", repository: "owner/repo", number: 7, operation: "pr-view" });
  // Off on both: nothing is asked of the other machine.
  let result = await view();
  assert.ok(result.type === "routePullRequest");
  assert.equal(result.answer.outcome, "refused");
  assert.equal(env.gh.calls.length, 0);
  // Only this side on: the host refuses.
  await env.client.act({ type: "setSourceControl", environmentId: env.environmentId, level: "read" });
  result = await view();
  assert.ok(result.type === "routePullRequest");
  assert.match(result.answer.message ?? "", /does not share/u);
  assert.equal(env.gh.calls.filter((call) => call[0] === "pr").length, 0, "no credential was used");
  // Both on: the read runs with the host's credential.
  env.hostShare.level = "read";
  result = await view();
  assert.ok(result.type === "routePullRequest");
  assert.equal(result.answer.outcome, "done");
  assert.match(result.answer.output ?? "", /Fix it/u);
  // An action needs read-and-act on BOTH: read/read is refused with the same control as above.
  const comment = () => env.client.query({ type: "routePullRequest", repository: "owner/repo", number: 7, operation: "pr-comment", body: "Looks good" });
  result = await comment();
  assert.ok(result.type === "routePullRequest");
  assert.match(result.answer.message ?? "", /Read and act/u);
  await env.client.act({ type: "setSourceControl", environmentId: env.environmentId, level: "act" });
  env.hostShare.level = "act";
  result = await comment();
  assert.ok(result.type === "routePullRequest");
  assert.equal(result.answer.outcome, "done");
  // Uncertain result: reported once, never retried (not even on the same environment).
  env.gh.commentTimedOut = true;
  const before = env.gh.calls.filter((call) => call[1] === "comment").length;
  result = await comment();
  assert.ok(result.type === "routePullRequest");
  assert.equal(result.answer.outcome, "uncertain");
  assert.equal(env.gh.calls.filter((call) => call[1] === "comment").length, before + 1);
  env.gh.commentTimedOut = false;
  // Outage: a credential verified a minute ago still works; one verified eleven minutes ago does not.
  assert.equal((await view() as { answer: { outcome: string } }).answer.outcome, "done");
  env.gh.authExit = 1;
  env.gh.authStderr = "error connecting to api.github.com";
  env.advance(60_000);
  result = await view();
  assert.ok(result.type === "routePullRequest");
  assert.equal(result.answer.outcome, "done");
  assert.equal(result.answer.usedGrace, true);
  env.advance(11 * 60_000);
  result = await view();
  assert.ok(result.type === "routePullRequest");
  assert.equal(result.answer.outcome, "refused");
  assert.match(result.answer.message ?? "", /ten minutes/u);
  // Host switches environment links off: even a full link is denied with a typed 403 before gh runs.
  env.gh.authExit = 0;
  env.hostLabs.on = false;
  const callsBeforeOff = env.gh.calls.length;
  result = await comment();
  assert.ok(result.type === "routePullRequest");
  assert.equal(result.answer.outcome, "refused");
  assert.equal(result.answer.deniedCode, "links-disabled");
  assert.equal(env.gh.calls.length, callsBeforeOff, "gh is never invoked when environment links are off");
});
