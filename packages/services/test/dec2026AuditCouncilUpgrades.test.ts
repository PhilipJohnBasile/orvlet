// SPDX-License-Identifier: Apache-2.0
// Pure-CPU verification suite for Dec 9, 2026 Audit Council upgrades
// (specs/dec-2026-audit-council-upgrades.md): Track 2A, Track 2B, and Track 4.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  canonicalizeMcpToolListForCache,
  evaluateStrictThinkingEosGuard,
  evaluateUnattendedTurnCapability,
  relocateDemotedReasoning,
  shedContextBeforeCompaction,
} from "@orvlet/shared/dec2026-audit-hardening";
import {
  ACP_SCHEMA_VERSION_V135,
  acpAuthLogoutRequestSchema,
  acpAuthMethodTerminalSchema,
  acpElicitationResponseSchema,
  acpSubagentRecordSchema,
  parseAcpV135AdditionalDirectories,
  parseAcpV135PlanUpdate,
} from "@orvlet/shared/dec2026-acp-v135";
import {
  Osc52HostConsentStore,
  sanitizeTerminalPtyReply,
} from "../src/terminal/terminalReplySecurity.js";
import {
  createMcpEventsClient,
  validateMcpClientHeaders,
} from "../src/session/automationMcpEventsClient.js";
import {
  filterModelWeightEntries,
  planEditSafeHubRefresh,
  planTensorDeltaDownload,
  resolveColdKvStoragePolicy,
} from "../src/model-foundry/tensorDeltaSync.js";
import {
  DEC_2026_FRONTIER_OPEN_WEIGHT_CATALOG,
  PENDING_ENGINE_PIN_UPGRADES,
  QWEN4_MTP_V2_SOURCE_SHA,
  computeMixqKlCardReceipt,
  emitFourWayIsolatedShardPlan,
  estimateKvCacheCapacity,
} from "../src/model-foundry/mtplxAndFrontierPack.js";
import { getProviderBusinessCodeMapping } from "../../../apps/orvlet-cli/packages/adapters/src/model/failure-provider-business-codes.js";
import { SqliteAgentDataStore } from "../../../apps/orvlet-cli/packages/adapters/src/storage/agent-data-store.js";

test("Track 2A: unattended turn capability lock blocks protected pushes, merges, releases and unsandboxed YOLO", () => {
  assert.equal(evaluateUnattendedTurnCapability("routine-cron", { kind: "git-push", targetBranch: "main" }).allowed, false);
  assert.equal(evaluateUnattendedTurnCapability("routine-cron", { kind: "git-merge" }).allowed, false);
  assert.equal(evaluateUnattendedTurnCapability("subagent", { kind: "git-tag-release" }).allowed, false);
  assert.equal(evaluateUnattendedTurnCapability("remote-bridge", { kind: "shell", commandText: "git -C /repo push origin main" }).allowed, false);
  assert.equal(evaluateUnattendedTurnCapability("human-interactive", { kind: "allow-all-yolo", sandboxed: false }).allowed, false);
  assert.equal(evaluateUnattendedTurnCapability("human-interactive", { kind: "allow-all-yolo", sandboxed: true }).allowed, true);
  assert.equal(evaluateUnattendedTurnCapability("routine-cron", { kind: "git-push", targetBranch: "feat/nightly-fix" }).allowed, true);
});

test("Track 2A: cross-model reasoning relocation, progressive shedding, strict-thinking EOS & MCP tool order", () => {
  const relocated = relocateDemotedReasoning(
    [
      { role: "assistant", provider: "openai", thinking: "internal chain", thinkingSignature: "sig-oai", text: "Done." },
      { role: "assistant", provider: "anthropic", thinking: "signed", thinkingSignature: "sig-ant", text: "Kept." },
    ],
    "anthropic",
  );
  assert.equal(relocated.relocatedCount, 1);
  assert.equal(relocated.strippedSignatures, 1);
  assert.equal(relocated.messages[0]?.thinking, undefined);
  assert.equal(relocated.messages[1]?.thinking, "signed");

  const shed = shedContextBeforeCompaction(
    [
      { role: "assistant", thinking: "x".repeat(4000), text: "Step 1" },
      { role: "user", text: "Screenshot", mediaHandles: [{ id: "img-1", mimeType: "image/png", approxTokens: 1200 }] },
      { role: "user", text: "Latest prompt" },
    ],
    { maxTokens: 300, keepRecentTurns: 1 },
  );
  assert.equal(shed.thinkingBlocksDropped, 1);
  assert.equal(shed.mediaBlobsSpilled, 1);
  assert.ok(shed.estimatedTokensSaved >= 2000);
  assert.equal(shed.stillExceedsBudget, false);

  const eosBlocked = evaluateStrictThinkingEosGuard({
    insideThinkBlock: true,
    thinkingTokensGenerated: 42,
    candidateIsEos: true,
    strictThinking: true,
  });
  assert.equal(eosBlocked.suppressEos, true);
  assert.equal(eosBlocked.forceCloseThinkTag, true);

  const budgetHit = evaluateStrictThinkingEosGuard({
    insideThinkBlock: true,
    thinkingTokensGenerated: 64,
    maxThinkingTokens: 64,
    candidateIsEos: false,
    strictThinking: true,
  });
  assert.equal(budgetHit.forceCloseThinkTag, true);

  const sorted = canonicalizeMcpToolListForCache([
    { server: "z-srv", name: "b" },
    { server: "a-srv", name: "z" },
    { server: "a-srv", name: "a" },
  ]);
  assert.deepEqual(sorted.map((t) => `${t.server}:${t.name}`), ["a-srv:a", "a-srv:z", "z-srv:b"]);
});

test("Track 2A: terminal PTY reply C0 sanitizer & per-host SSH OSC 52 consent", () => {
  const sanitized = sanitizeTerminalPtyReply("i=42;OK\u001b]52;c;evil\u0007\r\nrm -rf /\x1b[31m", "kitty-graphics");
  assert.equal(sanitized.safePayload.includes("\u001b"), false);
  assert.equal(sanitized.safePayload.includes("\r"), false);
  assert.equal(sanitized.safePayload.includes("\n"), false);
  assert.ok(sanitized.strippedCharacters > 0);

  const store = new Osc52HostConsentStore();
  assert.equal(store.evaluate({ hostId: "local", isRemoteSsh: false, byteLength: 64 }).decision, "allow");
  assert.equal(store.evaluate({ hostId: "gpu-box", isRemoteSsh: true, byteLength: 64 }).decision, "prompt");
  store.setHostDecision("GPU-BOX", "allow");
  assert.equal(store.evaluate({ hostId: "gpu-box", isRemoteSsh: true, byteLength: 64 }).decision, "allow");
  assert.equal(store.evaluate({ hostId: "gpu-box", isRemoteSsh: true, byteLength: 999_999 }).decision, "deny");
});

test("Track 2A: HTTP 200 SSE overload codes & AgentData AbortSignal cancellation", async (t) => {
  assert.equal(getProviderBusinessCodeMapping("server_is_overloaded")?.retryable, true);
  assert.equal(getProviderBusinessCodeMapping("rate_limit_exceeded")?.retryable, true);

  const dir = await mkdtemp(join(tmpdir(), "orvlet-agent-data-cancel-"));
  const store = new SqliteAgentDataStore({ rootDir: dir, busyTimeoutMs: 1000 });
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const ac = new AbortController();
  ac.abort(new Error("Tool turn cancelled"));
  await assert.rejects(() => store.get("agent-a", "state", { signal: ac.signal }), /Tool turn cancelled/);
  await store.set("agent-a", "ok", { v: 1 });
  store.interruptAgent("agent-a");
  assert.deepEqual((await store.get("agent-a", "ok"))?.value, { v: 1 });
});

test("Track 2B: SEP-3415 streamEvents, SEP-414 traceparent/x-mcp-header validation & ACP v1.35 schemas", async () => {
  const headers = validateMcpClientHeaders({
    traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    mcpHeaders: { "X-MCP-Tenant": "local-dev" },
  });
  assert.equal(headers["x-mcp-tenant"], "local-dev");
  assert.throws(() => validateMcpClientHeaders({ traceparent: "bad-trace" }), /Invalid W3C traceparent/);
  assert.throws(() => validateMcpClientHeaders({ mcpHeaders: { "authorization": "secret" } }), /Invalid strict x-mcp-header/);

  const received: unknown[] = [];
  let sawTraceparent = "";
  const client = createMcpEventsClient("http://127.0.0.1:4399/mcp", {
    traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    fetch: async (_input, init) => {
      const h = new Headers(init?.headers);
      sawTraceparent = h.get("traceparent") ?? "";
      return new Response(
        'data: {"cursor":"cur-2","event":{"id":"ev-1","name":"build.done","payload":{"ok":true}}}\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  const streamed = await client.streamEvents({
    name: "build.done",
    arguments: {},
    cursor: "cur-1",
    onEvent: (ev) => received.push(ev),
  });
  assert.equal(streamed.received, 1);
  assert.equal(streamed.cursor, "cur-2");
  assert.equal(received.length, 1);
  assert.match(sawTraceparent, /^00-4bf92f35/);
  await client.close();

  assert.equal(ACP_SCHEMA_VERSION_V135, "1.35.0");
  assert.equal(parseAcpV135PlanUpdate({
    method: "session/plan_update",
    params: { sessionId: "s1", revision: 2, entries: [{ id: "1", title: "Audit", status: "completed" }] },
  }).params.entries.length, 1);
  assert.equal(acpSubagentRecordSchema.parse({
    subagentId: "sub-1",
    parentSessionId: "s1",
    role: "Auditor",
    status: "running",
    workspacePath: "/workspace/repo",
  }).role, "Auditor");
  assert.equal(acpAuthMethodTerminalSchema.parse({ type: "terminal", methodId: "cli", displayName: "CLI", command: "login" }).supportsLogout, true);
  assert.equal(acpAuthLogoutRequestSchema.parse({ method: "auth/logout", params: { methodId: "cli" } }).params.revokeRemoteSession, true);
  assert.equal(acpElicitationResponseSchema.parse({ requestId: "r1", action: "accept", verifiedRequester: true }).verifiedRequester, true);
  assert.equal(parseAcpV135AdditionalDirectories({
    sessionId: "s1",
    additionalDirectories: [{ path: "C:\\dev\\Orvlet", readOnly: true }],
  }).additionalDirectories.length, 1);
});

test("Track 2B & Track 4: tensor delta -97%, edit-safe refresh, exFAT filter, 4-way shards, KL card & NVFP4 KV", () => {
  const delta = planTensorDeltaDownload(
    [
      { name: "model.layers.0.weight", dtype: "U32", byteOffset: 0, byteLength: 23_050_000_000, sha256: "aaa" },
      { name: "mtp.head.weight", dtype: "U32", byteOffset: 23_050_000_000, byteLength: 610_000_000, sha256: "old" },
    ],
    [
      { name: "model.layers.0.weight", dtype: "U32", byteOffset: 0, byteLength: 23_050_000_000, sha256: "aaa" },
      { name: "mtp.head.weight", dtype: "U32", byteOffset: 23_050_000_000, byteLength: 610_000_000, sha256: "new" },
    ],
  );
  assert.equal(delta.reusedTensors.length, 1);
  assert.equal(delta.rangesToFetch.length, 1);
  assert.ok(delta.savingsPct > 97, `expected >97% savings, got ${delta.savingsPct}`);

  const refresh = planEditSafeHubRefresh(
    [
      { relativePath: "chat_template.jinja", sha256: "custom", userModified: true },
      { relativePath: "config.json", sha256: "v1" },
    ],
    [
      { relativePath: "chat_template.jinja", sha256: "upstream" },
      { relativePath: "config.json", sha256: "v2" },
      { relativePath: "ngram-table.safetensors", sha256: "partial", complete: false },
    ],
  );
  assert.deepEqual(refresh.preservedUserFiles, ["chat_template.jinja"]);
  assert.deepEqual(refresh.refusedIncompleteFiles, ["ngram-table.safetensors"]);
  assert.equal(refresh.canApplyCleanly, false);

  const filtered = filterModelWeightEntries(["model-00001.safetensors", "._model-00001.safetensors", "mtp.safetensors"]);
  assert.deepEqual(filtered.accepted, ["model-00001.safetensors", "mtp.safetensors"]);
  assert.deepEqual(filtered.ignoredAppleDouble, ["._model-00001.safetensors"]);

  const coldPolicy = resolveColdKvStoragePolicy({ platform: "darwin", isExternalOrNetworkVolume: true, coldKvActive: true });
  assert.equal(coldPolicy.useFNocache, true);
  assert.equal(coldPolicy.prewarmInitialWeightPages, true);

  const shardPlan = emitFourWayIsolatedShardPlan({
    modelId: "Qwen/Qwen4-35B-A3B",
    languageShards: 6,
    backboneGib: 22.3,
    pleTableGib: 12.8,
    visionShardsMib: 893,
    mtpQuantProfile: "4bit-g32-speed",
    mtpSourceSha: QWEN4_MTP_V2_SOURCE_SHA,
  });
  assert.equal(shardPlan.groups.length, 4);
  assert.equal(shardPlan.mtpContract.staleDec4WeightWarning, false);
  assert.ok(shardPlan.textOnlyUmaSavedGib > 0.85);
  assert.equal(shardPlan.groups[3]?.lazyLoadOnMultimodalOnly, true);

  const klCard = computeMixqKlCardReceipt({
    samples: [
      { bf16Logits: [4.2, 1.1, -0.5, 0.2], quantLogits: [4.15, 1.12, -0.48, 0.19] },
      { bf16Logits: [0.3, 3.8, 1.0, -1.2], quantLogits: [0.32, 3.78, 1.02, -1.18] },
    ],
    residentGib: 22.9,
    pleTableGib: 11.9,
  });
  assert.equal(klCard.top1AgreementPct, 100);
  assert.equal(klCard.beatsReferenceKlBaseline, true);

  const kvNvfp4 = estimateKvCacheCapacity({
    budgetGib: 27.5,
    numKvLayers: 40,
    numKvHeads: 4,
    headDim: 128,
    format: "nvfp4",
    loopPasses: 3,
    commitP1Policy: true,
  });
  assert.equal(kvNvfp4.effectiveLayers, 40);
  assert.ok(kvNvfp4.capacityMultiplierVsQ8 >= 1.7);
  assert.ok(DEC_2026_FRONTIER_OPEN_WEIGHT_CATALOG.length >= 8);
  assert.equal(PENDING_ENGINE_PIN_UPGRADES.length, 4);
});

test("Track 2B & Track 4 planners reject invalid geometry and duplicate tensor names", () => {
  assert.throws(() => emitFourWayIsolatedShardPlan({
    modelId: "x", languageShards: 2, backboneGib: -1, pleTableGib: 1, visionShardsMib: 1,
    mtpQuantProfile: "bf16-raw",
  }), /non-negative backboneGib/);
  assert.throws(() => emitFourWayIsolatedShardPlan({
    modelId: "x", languageShards: Number.NaN, backboneGib: 1, pleTableGib: 1, visionShardsMib: 1,
    mtpQuantProfile: "bf16-raw",
  }), /non-negative languageShards/);
  const header = { name: "a.weight", dtype: "U32", byteOffset: 0, byteLength: 8, sha256: "s" };
  assert.throws(() => planTensorDeltaDownload([], [header, header]), /Duplicate remote tensor header/);
  assert.throws(() => planTensorDeltaDownload([header, header], []), /Duplicate local tensor header/);
  assert.throws(() => planTensorDeltaDownload([], [{ ...header, byteLength: -1 }]), /invalid byte geometry/);
});
