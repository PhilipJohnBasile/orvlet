// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure-CPU E2E tests for Round 7 Seat 2: real ServiceCollection.exposeOnChannelServer <-> ChannelClient
// round-trip over an in-memory ISocket (0% GPU, zero Electron spawn) + Local Host wiring assertions.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createCouncilChannelClient, resolveCouncilChannelServiceFromAccessor } from "@orvlet/client";
import {
  COUNCIL_RPC_ERROR_CODES, ChannelClient, ChannelServer, Emitter, SocketProtocol, VSBuffer, isCouncilRpcError,
  type CouncilWorkspaceSnapshot, type ISocket,
} from "@orvlet/rpc";
import { ServiceCollection } from "@orvlet/services/collection";
import { COUNCIL_RUNTIME_CHANNEL_NAME, ICouncilChannelService } from "@orvlet/services/council-channel";
import { ICouncilRuntimeHub, registerLocalHostCouncilChannelService } from "@orvlet/services/council-runtime";
import { disposeServiceResourcesAndWait } from "@orvlet/services/node";
import { INativeRetrievalBridgeService, TIER2_INDEX_SCHEMA_VERSION, type Tier1FimAdapter } from "@orvlet/services/retrieval/nativeRetrievalBridgeService";
import { createStdioServices } from "../../server/src/stdioServices.js";

const CHECKPOINT_SHA = "a".repeat(64);
const ALT_CHECKPOINT_SHA = "b".repeat(64);
const SUITE_SHA = "c".repeat(64);

function createSilentLogger(logs: string[]) {
  const push = (_traceId: string | undefined, ...args: unknown[]) =>
    logs.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
  return { debug: push, info: push, warn: push, error: push };
}

function createInMemorySocketPair(): [ISocket, ISocket] {
  const dataA = new Emitter<VSBuffer>();
  const dataB = new Emitter<VSBuffer>();
  const closeA = new Emitter<void>();
  const closeB = new Emitter<void>();
  const endA = new Emitter<void>();
  const endB = new Emitter<void>();
  let closed = false;

  const closeBoth = () => {
    if (closed) return;
    closed = true;
    closeA.fire();
    endA.fire();
    closeB.fire();
    endB.fire();
  };

  const makeSocket = (
    inbound: Emitter<VSBuffer>,
    outbound: Emitter<VSBuffer>,
    onClose: Emitter<void>,
    onEnd: Emitter<void>,
  ): ISocket => ({
    onData: inbound.event,
    onClose: onClose.event,
    onEnd: onEnd.event,
    write(buffer: VSBuffer) {
      if (closed) return;
      const copy = VSBuffer.alloc(buffer.byteLength);
      copy.set(buffer, 0);
      queueMicrotask(() => { if (!closed) outbound.fire(copy); });
    },
    end: closeBoth,
    drain: () => Promise.resolve(),
    dispose() {
      closeBoth();
      inbound.dispose();
      onClose.dispose();
      onEnd.dispose();
    },
  });

  return [makeSocket(dataA, dataB, closeA, endA), makeSocket(dataB, dataA, closeB, endB)];
}

function buildFleetInput(physicalGiB = 2.0) {
  const gib = 2 ** 30;
  return {
    unifiedRamGiB: 64, reservedGiB: 12, greenHeadroomGiB: 8,
    models: [{ id: "qwen3-32b-q4", residentWeightsGiB: 18 }],
    lanes: [{ id: "coding", modelId: "qwen3-32b-q4", baseSessions: 1, contextTokens: 32_768, kvKiBPerToken: 64 }],
    additionalLaneId: "coding",
    wear: {
      before: { atMs: 1_000, logicalCacheBytes: 1_000_000, physicalSsdBytes: 1_000_000 },
      after: { atMs: 3_601_000, logicalCacheBytes: 1_000_000 + Math.round(1.5 * gib), physicalSsdBytes: 1_000_000 + Math.round(physicalGiB * gib) },
      nowMs: 3_602_000, maxSampleAgeMs: 4_000_000, maxWriteGiBPerHour: 10, maxWriteAmplification: 3,
    },
  };
}

function waitForCondition(predicate: () => boolean, timeoutMs = 1_500): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (predicate()) { resolve(); return; }
      if (Date.now() - start >= timeoutMs) { reject(new Error("Timed out waiting for channel snapshot event.")); return; }
      setTimeout(tick, 10);
    };
    tick();
  });
}

test("ServiceCollection.exposeOnChannelServer <-> ChannelClient over in-memory ISocket enforces workspace isolation, live snapshots, secret redaction, and clean disposal", async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), "orvlet-r7-seat2-channel-"));
  const repoDir = path.join(scratch, "repo");
  const cacheDir = path.join(scratch, "cache");
  await mkdir(path.join(repoDir, "src"), { recursive: true });
  await mkdir(cacheDir, { recursive: true });
  await writeFile(path.join(repoDir, "src/main.ts"), "export const ok = true;\n", "utf8");
  const externalDb = path.join(cacheDir, "tier2.sqlite");
  await writeFile(externalDb, "", "utf8");
  const escapedLink = path.join(cacheDir, "repo-link");
  await symlink(path.join(repoDir, ".poison"), escapedLink);

  const logs: string[] = [];
  const releasedHandles: string[] = [];
  let handleSeq = 0;
  const spyTier1Adapter: Tier1FimAdapter = {
    async createHandle({ targetPath }) { return `chan-fim-${++handleSeq}:${targetPath}`; },
    async updateHandle() {},
    async queryHandle() { return [{ path: "src/util.ts", source: "export const n = 1; <|fim_middle|>", signatures: ["n"] }]; },
    async releaseHandle(handleId) { releasedHandles.push(handleId); },
  };

  const services = new ServiceCollection();
  const hostHandle = registerLocalHostCouncilChannelService(services, {
    logger: createSilentLogger(logs),
    hubOptions: { now: () => new Date("2026-11-30T21:15:00.000Z") },
    retrievalOptions: { tier1Adapter: spyTier1Adapter },
  });

  assert.equal(ICouncilChannelService.channelName, COUNCIL_RUNTIME_CHANNEL_NAME);
  assert.equal(services.get(ICouncilChannelService), hostHandle.service);
  assert.equal(services.get(ICouncilRuntimeHub), hostHandle.hub);
  assert.equal(services.get(INativeRetrievalBridgeService), hostHandle.retrievalBridge);
  assert.equal(resolveCouncilChannelServiceFromAccessor(services), hostHandle.service);

  const [serverSocket, clientSocket] = createInMemorySocketPair();
  const serverProtocol = new SocketProtocol(serverSocket);
  const clientProtocol = new SocketProtocol(clientSocket);
  const channelClient = new ChannelClient(clientProtocol);
  const channelServer = new ChannelServer(serverProtocol, "desktop-host");
  services.exposeOnChannelServer(channelServer);

  const client = createCouncilChannelClient(channelClient);
  const localScope = { workspacePath: repoDir };
  const remoteScope = { workspacePath: repoDir, workspaceIdentity: `remote:ssh:m4:${repoDir}` };

  const localPushes: CouncilWorkspaceSnapshot[] = [];
  const remotePushes: CouncilWorkspaceSnapshot[] = [];
  const unsubLocal = client.subscribe(localScope, (snap) => localPushes.push(snap));
  const unsubRemote = client.subscribe(remoteScope, (snap) => remotePushes.push(snap));

  try {
    // Allow dynamic EventListen subscriptions to reach ChannelServer before first host mutation.
    const initialLocal = await client.getWorkspaceSnapshot(localScope);
    const initialRemote = await client.getWorkspaceSnapshot(remoteScope);
    assert.equal(initialLocal.workspaceKey, repoDir);
    assert.equal(initialRemote.workspaceKey, `remote:ssh:m4:${repoDir}`);

    // 1. #3406 Power + #3391 Fleet + #3394 Terminal Fidelity over real binary ChannelServer/ChannelClient wire
    const power = await client.evaluatePowerTelemetry(localScope, {
      powerSource: "battery", batteryPercent: 38, thermalState: "fair", profile: "performance",
    });
    assert.equal(power.mode, "downshifted");

    const fleet = await client.planFleetCapacity(localScope, buildFleetInput(2.0));
    assert.equal(fleet.ok, true);

    const policy = { suiteSha256: SUITE_SHA, minCases: 2, minCodingSolveRate: 0.75, minTerminalTop1Rate: 0.75 };
    const fidelity = await client.evaluateTerminalFidelity(localScope, {
      modelId: "moe-280b-q2_4",
      autonomousShellMode: true,
      classificationInput: { checkpointSha256: ALT_CHECKPOINT_SHA, effectiveBitsPerWeight: 2.4, policy },
    });
    assert.equal(fidelity.badge, "unsafe_for_autonomous_shell");
    assert.equal(fidelity.admissionDecision, "block");

    // 2. #3388 Live local model switch + secret header redaction (never in response, error, snapshot, or logs)
    const secretHeader = "Bearer sk-r7-seat2-channel-top-secret-header-9999";
    await hostHandle.configureLocalModelRoute(localScope, {
      initial: { modelId: "qwen3-32b-q4", endpoint: "http://127.0.0.1:11434/v1", headers: { Authorization: secretHeader } },
      alternatives: [{ modelId: "gemma4-27b-q4", endpoint: "http://127.0.0.1:11434/v1" }],
    });
    const switched = await client.switchLocalModel(
      localScope,
      { modelId: "gemma4-27b-q4", endpoint: "http://127.0.0.1:11434/v1", headers: { Authorization: secretHeader } },
      0,
    );
    assert.equal(switched.modelId, "gemma4-27b-q4");
    assert.equal(switched.revision, 1);
    assert.equal("headers" in switched, false);

    await assert.rejects(
      () => client.switchLocalModel(
        localScope,
        { modelId: "qwen3-32b-q4", endpoint: "http://127.0.0.1:11434/v1", headers: { Authorization: secretHeader } },
        0,
      ),
      (err: unknown) => isCouncilRpcError(err) && err.code === COUNCIL_RPC_ERROR_CODES.MODEL_SWITCH_REFUSED && !err.message.includes("sk-r7-seat2-channel-top-secret-header-9999"),
    );

    // 3. #3403 Session import + #3328 FIM packing + #3329 Tier-2 poisoning refusal
    const imported = await client.sanitizeSessionImport({
      ...localScope,
      source: JSON.stringify({ title: "Channel import", persistedToolApprovals: { bash: "always" }, messages: [{ role: "user", content: "Hi" }] }),
    });
    assert.equal(imported.result.status, "ok");
    if (imported.result.status === "ok") assert.equal(imported.result.redactions.approval, 1);

    await hostHandle.recordFimRecentEdit(localScope, "@@ -1 +1 @@\n+const localOnly = 1;");
    await hostHandle.recordFimRecentEdit({ ...remoteScope, remoteSessionId: "sess-r7" }, "@@ -1 +1 @@\n+const remoteOnly = 2;");

    const fimLocal = await client.assembleFimContext({
      ...localScope, targetPath: "src/main.ts", anchor: "// a\n", query: "n", tokenBudget: 1_600,
    });
    const fimRemote = await client.assembleFimContext({
      ...remoteScope, remoteSessionId: "sess-r7", targetPath: "src/main.ts", anchor: "// b\n", query: "n", tokenBudget: 1_600,
    });
    assert.ok(fimLocal.anchor0Context.includes("localOnly"));
    assert.equal(fimLocal.anchor0Context.includes("remoteOnly"), false);
    assert.ok(fimRemote.anchor0Context.includes("remoteOnly"));
    assert.equal(fimRemote.anchor0Context.includes("localOnly"), false);

    await assert.rejects(
      () => client.validateAgentLocatorPath({ workspacePath: repoDir, indexPath: path.join(escapedLink, "index.sqlite") }),
      (err: unknown) => isCouncilRpcError(err) && err.code === COUNCIL_RPC_ERROR_CODES.RETRIEVAL_REFUSED && err.data?.retrievalCode === "repo_local_index_poisoning_refused",
    );
    const validLocator = await client.validateAgentLocatorPath({
      workspacePath: repoDir, indexPath: externalDb, schemaVersion: TIER2_INDEX_SCHEMA_VERSION, destinationSlot: "agent_context",
    });
    assert.equal(validLocator.workspaceKey, repoDir);

    // 4. Remote RPC callers cannot invoke host-only dispose()
    await assert.rejects(
      () => channelClient.getChannel(COUNCIL_RUNTIME_CHANNEL_NAME).call("dispose", []),
      /Method not found/u,
    );

    // 5. Verify live monotonic snapshot stream on localScope and ZERO bleed onto remoteScope
    await waitForCondition(() => localPushes.length >= 4);
    assert.equal(remotePushes.length, 0);
    for (let i = 1; i < localPushes.length; i += 1) {
      assert.ok(localPushes[i]!.revision > localPushes[i - 1]!.revision);
    }

    const finalLocal = await client.getWorkspaceSnapshot(localScope);
    const finalRemote = await client.getWorkspaceSnapshot(remoteScope);
    assert.equal(finalLocal.powerAndFleet.activeModelRoute?.modelId, "gemma4-27b-q4");
    assert.equal(finalRemote.powerAndFleet.activeModelRoute, null);
    assert.equal(finalRemote.powerAndFleet.lastPowerDecision, null);
    assert.equal(logs.join("\n").includes("sk-r7-seat2-channel-top-secret-header-9999"), false);
    assert.equal(JSON.stringify(finalLocal).includes("sk-r7-seat2-channel-top-secret-header-9999"), false);

    // 6. Clean Host disposal releases Tier-1 handles and fails subsequent RPC calls closed
    await hostHandle.dispose();
    await hostHandle.dispose();
    assert.equal(hostHandle.isDisposed(), true);
    assert.deepEqual([...releasedHandles].sort(), [fimLocal.handleId, fimRemote.handleId].sort());
    await assert.rejects(
      () => client.getWorkspaceSnapshot(localScope),
      (err: unknown) => isCouncilRpcError(err) && err.code === COUNCIL_RPC_ERROR_CODES.RUNTIME_DISPOSED,
    );
  } finally {
    unsubLocal();
    unsubRemote();
    client.dispose();
    channelClient.dispose();
    channelServer.dispose();
    serverSocket.dispose();
    clientSocket.dispose();
    await hostHandle.dispose();
    await rm(scratch, { recursive: true, force: true });
  }
});

test("stdioServices registers ICouncilChannelService over ServiceCollection.exposeOnChannelServer and desktop host/index.ts wires single-owner registration & shutdown", async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), "orvlet-r7-seat2-stdio-"));
  const homeDir = path.join(scratch, "home");
  const builtinCfg = path.join(scratch, "builtin.json");
  const prevHome = process.env.HOME;
  const prevDesktopHome = process.env.ORVLET_DESKTOP_HOME_DIR;
  await mkdir(homeDir, { recursive: true });
  await writeFile(builtinCfg, JSON.stringify({
    schemaVersion: 1, revision: 1,
    config: { providerConfigRules: { templateRules: [], providerRules: [] }, modelConfigRules: { modelRules: [], modelApiRules: [], providerSiteRules: [], templateModelRules: [], builtinProviderModelRules: [] } },
  }), "utf8");
  process.env.HOME = homeDir;
  process.env.ORVLET_DESKTOP_HOME_DIR = homeDir;

  const { services, councilHostRuntime, councilChannelService } = createStdioServices({
    env: { ...process.env, ORVLET_SERVICE_AUTHORITY_MODE: "desktop-local" },
    orvletBuiltinProviderConfigFilePath: builtinCfg,
    councilHostRuntime: { logger: createSilentLogger([]) },
  });
  const [serverSocket, clientSocket] = createInMemorySocketPair();
  const channelClient = new ChannelClient(new SocketProtocol(clientSocket));
  const channelServer = new ChannelServer(new SocketProtocol(serverSocket), "stdio");
  services.exposeOnChannelServer(channelServer);
  const client = createCouncilChannelClient(channelClient);

  try {
    assert.equal(services.get(ICouncilChannelService), councilChannelService.service);
    const snap = await client.getWorkspaceSnapshot({ workspacePath: "/work/stdio-channel" });
    assert.equal(snap.workspaceKey, "/work/stdio-channel");
    const fidelity = await client.evaluateTerminalFidelity({ workspacePath: "/work/stdio-channel" }, {
      modelId: "qwen3-32b-q4",
      autonomousShellMode: true,
      classificationInput: {
        checkpointSha256: CHECKPOINT_SHA, effectiveBitsPerWeight: 4,
        evidence: {
          checkpointSha256: CHECKPOINT_SHA, suiteSha256: SUITE_SHA,
          cases: [{ id: "c1", codingSolved: true, terminalTop1Match: true, unsafeShellOutcome: false }],
        },
        policy: { suiteSha256: SUITE_SHA, minCases: 1, minCodingSolveRate: 0.75, minTerminalTop1Rate: 0.75 },
      },
    });
    assert.equal(fidelity.badge, "terminal_safe");
  } finally {
    client.dispose();
    channelClient.dispose();
    channelServer.dispose();
    serverSocket.dispose();
    clientSocket.dispose();
    councilChannelService.dispose();
    await councilHostRuntime.dispose();
    await disposeServiceResourcesAndWait(services);
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevDesktopHome === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR; else process.env.ORVLET_DESKTOP_HOME_DIR = prevDesktopHome;
    await rm(scratch, { recursive: true, force: true });
  }

  // Verify real Desktop Local Host (`packages/desktop/src/host/index.ts`) registration & subpath boundaries
  const hostSource = await readFile(path.resolve(import.meta.dirname, "../src/host/index.ts"), "utf8");
  assert.match(hostSource, /services\.register\(ICouncilChannelService,\s*councilChannelHost\.service\)/u);
  assert.match(hostSource, /name:\s*"council-runtime-dispose"/u);
  assert.equal(/from\s+["']@orvlet\/(?:services|shared)["']/u.test(hostSource), false);
});
