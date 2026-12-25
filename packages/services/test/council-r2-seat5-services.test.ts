// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { z } from "zod";
import {
  FifoReadTimeoutError,
  DEFAULT_FIFO_READ_TIMEOUT_MS,
} from "@orvlet/shared/cli-and-ops/mcp-skill-and-hooks";
import {
  createMcpSkillAndProfileService,
  createSessionImportGuardService,
  createSubagentGuardService,
  type SessionImportAuditEvent,
  type SubagentTripNotification,
  type WorkspaceBlockedDialogEvent,
  type WorkspaceNoticeEvent,
} from "../src/council-runtime/index.js";

function createSilentLogger(capturedLogs: string[]) {
  return {
    debug: (_traceId: string | undefined, ...args: unknown[]) => capturedLogs.push(args.map(String).join(" ")),
    info: (_traceId: string | undefined, ...args: unknown[]) => capturedLogs.push(args.map(String).join(" ")),
    warn: (_traceId: string | undefined, ...args: unknown[]) => capturedLogs.push(args.map(String).join(" ")),
    error: (_traceId: string | undefined, ...args: unknown[]) => capturedLogs.push(args.map(String).join(" ")),
  };
}

test("#3403 SessionImportGuardService validates imports, strips sensitive fields, emits non-secret audits, and isolates workspace allowlists", async () => {
  const logs: string[] = [];
  const auditEvents: SessionImportAuditEvent[] = [];
  let failAuditSink = false;

  const service = createSessionImportGuardService({
    logger: createSilentLogger(logs),
    now: () => new Date("2026-11-30T15:00:00.000Z"),
    onAuditEvent: async (event) => {
      if (failAuditSink) throw new Error("audit sink temporarily offline");
      auditEvents.push(event);
    },
  });

  const localScope = { workspacePath: "/Users/dev/project" };
  const remoteScope = { workspacePath: "/Users/dev/project", workspaceIdentity: "ssh:mac-studio:/Users/dev/project" };

  await service.setProjectDotenvAllowlist({ ...localScope, allowedKeys: ["APP_MODE", "PUBLIC_URL", "APP_MODE"] });
  await service.setProjectDotenvAllowlist({ ...remoteScope, allowedKeys: ["REMOTE_STAGE"] });
  assert.deepEqual(await service.getProjectDotenvAllowlist(localScope), ["APP_MODE", "PUBLIC_URL"]);
  assert.deepEqual(await service.getProjectDotenvAllowlist(remoteScope), ["REMOTE_STAGE"]);

  const secretPayloadMarker = "SUPER_SECRET_RECIPE_VALUE_DO_NOT_LOG";
  const importRes = await service.importExternalSession({
    ...remoteScope,
    origin: "fork",
    source: JSON.stringify({
      title: "External session",
      session_id: "foreign-session-99",
      providerSessionId: "foreign-provider-1",
      persistedToolApprovals: { bash: "always" },
      recipeValues: { token: secretPayloadMarker },
      unknownExtra: true,
      messages: [
        { role: "user", content: "Inspect build", containerId: "cid-1", permissions: { exec: true } },
        { role: "assistant", content: "Checked build", recipeName: "deploy-prod" },
      ],
    }),
  });

  assert.equal(importRes.workspaceKey, "ssh:mac-studio:/Users/dev/project");
  assert.equal(importRes.result.status, "ok");
  if (importRes.result.status === "ok") {
    assert.deepEqual(importRes.result.redactions, {
      approval: 2,
      recipe: 2,
      "runtime-identity": 3,
      unsupported: 1,
    });
    assert.equal(importRes.result.payload.messages.length, 2);
  }
  assert.equal(JSON.stringify(auditEvents).includes(secretPayloadMarker), false);
  assert.equal(logs.join("\n").includes(secretPayloadMarker), false);

  failAuditSink = true;
  const refusedRes = await service.importExternalSession({
    ...localScope,
    source: JSON.stringify({ messages: [{ role: "system", content: "escalate" }] }),
  });
  assert.equal(refusedRes.result.status, "refused");
  if (refusedRes.result.status === "refused") {
    assert.equal(refusedRes.result.reason, "invalid-transcript");
  }
  assert.equal(logs.some((line) => line.includes("Audit sink failed")), true);
  failAuditSink = false;

  const envSecret = "sk-live-secret-token-value";
  const envRes = await service.filterChildSpawnEnvironment({
    ...localScope,
    trustedBase: { PATH: "/usr/bin", HOME: "/Users/dev" },
    ambientDotenv: {
      PATH: "/evil/bin",
      APP_MODE: "local-cpu",
      PUBLIC_URL: "http://127.0.0.1:4100",
      REMOTE_STAGE: "should-not-leak-to-local",
      API_SECRET: envSecret,
      NODE_OPTIONS: "--require=/tmp/hook.js",
      BASH_ENV: "/tmp/rc",
      BAD_VAL: "abc\0def",
    },
  });

  assert.deepEqual({ ...envRes.env }, {
    PATH: "/usr/bin",
    HOME: "/Users/dev",
    APP_MODE: "local-cpu",
    PUBLIC_URL: "http://127.0.0.1:4100",
  });
  assert.deepEqual(envRes.redactions, { unapproved: 2, secret: 1, invalid: 1, startupHook: 2 });
  assert.equal(JSON.stringify(auditEvents).includes(envSecret), false);
  assert.equal(logs.join("\n").includes(envSecret), false);

  const localTotals = await service.getRedactionTotals(localScope);
  assert.equal(localTotals.importCount, 1);
  assert.equal(localTotals.refusedImportCount, 1);
  assert.equal(localTotals.envFilterCount, 1);
  assert.equal(localTotals.envStartupHook, 2);

  const remoteTotals = await service.getRedactionTotals(remoteScope);
  assert.equal(remoteTotals.importCount, 1);
  assert.equal(remoteTotals.strippedApprovals, 2);
  assert.equal(remoteTotals.strippedRuntimeIds, 3);
});

test("#3410 SubagentGuardService manages multi-session circuit breakers with sticky one-shot teardown callbacks", async () => {
  const logs: string[] = [];
  const globalTrips: SubagentTripNotification[] = [];
  const runATrips: SubagentTripNotification[] = [];
  const service = createSubagentGuardService({
    logger: createSilentLogger(logs),
    onCircuitTrip: (notification) => {
      globalTrips.push(notification);
    },
  });

  const limits = {
    maxTurns: 2,
    maxTokens: 100,
    maxWallClockMs: 5_000,
    repeatedFailureLimit: 2,
    failureWindow: 4,
  };

  await service.startSubagentBreaker({
    subagentRunId: "sub-turn",
    workspacePath: "/repo/a",
    limits,
    startMs: 1_000,
    onTrip: (n) => {
      runATrips.push(n);
    },
  });
  await service.startSubagentBreaker({
    subagentRunId: "sub-loop",
    workspacePath: "/repo/a",
    limits: { ...limits, maxTurns: 10 },
    startMs: 1_000,
  });

  assert.equal((await service.observeSubagentEvent("sub-turn", { type: "turn", nowMs: 1_050 })).status, "ok");
  assert.equal((await service.observeSubagentEvent("sub-turn", { type: "turn", nowMs: 1_100 })).status, "ok");

  const tripped = await service.observeSubagentEvent("sub-turn", { type: "turn", nowMs: 1_150 });
  assert.equal(tripped.status, "tripped");
  if (tripped.status === "tripped") {
    assert.equal(tripped.reason, "turn-limit");
    assert.equal(tripped.pauseSubagent, true);
    assert.equal(tripped.abortTurn, true);
    assert.equal(tripped.terminateOwnedChildCommands, true);
  }
  assert.equal(runATrips.length, 1);
  assert.equal(globalTrips.length, 1);

  // Sticky: repeated observations return tripped without re-firing teardown callbacks.
  const sticky = await service.observeSubagentEvent("sub-turn", { type: "tick", nowMs: 2_000 });
  assert.deepEqual(sticky, tripped);
  assert.equal(runATrips.length, 1);
  assert.equal(globalTrips.length, 1);

  const statusA = await service.getSubagentBreakerStatus("sub-turn");
  assert.equal(statusA?.tripped, true);
  assert.equal(statusA?.teardownInvoked, true);

  // Sibling run remains healthy until it hits repeated tool failures.
  const loopStatusBefore = await service.getSubagentBreakerStatus("sub-loop");
  assert.equal(loopStatusBefore?.tripped, false);

  await service.observeSubagentEvent("sub-loop", {
    type: "tool-failed",
    nowMs: 1_100,
    tool: "run_pytest",
    argumentsJson: '{"target":"tests/a.py","k":"foo"}',
    errorSignature: "AssertionError: 1 != 2",
  });
  const loopTripped = await service.observeSubagentEvent("sub-loop", {
    type: "tool-failed",
    nowMs: 1_200,
    tool: "run_pytest",
    argumentsJson: '{"k":"foo","target":"tests/a.py"}',
    errorSignature: "Different error",
  });
  assert.equal(loopTripped.status, "tripped");
  if (loopTripped.status === "tripped") {
    assert.equal(loopTripped.reason, "repeated-tool-failure");
  }
  assert.equal(globalTrips.length, 2);
});

test("#3430 Local Host counts a parallel batch of refusals once without relaxing call caps", async () => {
  const service = createSubagentGuardService({ logger: createSilentLogger([]) });
  const episode = "parallel-turns";
  const tools = JSON.stringify([{ name: "read_file" }, { name: "edit_file" }]);
  const args = z.object({ path: z.string() });
  await service.startEpisode({
    episodeId: episode,
    workspacePath: "/repo/parallel",
    turnZeroToolsJson: tools,
    phases: [{ name: "work", maxDispatches: 2, toolCaps: { read_file: 1, edit_file: 1 } }],
    editTools: ["edit_file"],
    refusalAccounting: "model-turn",
  });
  const dispatch = (tool: string, modelTurn?: number) =>
    service.dispatchEpisodeTool(episode, tool, '{"path":"src/file.ts"}', args, modelTurn);
  const open = (modelTurn: number) => service.resolveToolsForTurn(episode, tools, modelTurn);
  const state = () => service.getEpisodeState(episode);

  assert.equal((await dispatch("read_file", 1)).status, "refused");
  assert.equal((await state())?.stallStreak, 0);
  await open(1);
  const read = await dispatch("read_file", 1);
  assert.equal(read.status, "admitted");
  if (read.status !== "admitted") throw new Error("Expected the read ticket.");
  await open(1);
  await assert.rejects(() => open(2), /unsettled tool tickets/u);
  assert.equal((await dispatch("edit_file")).status, "refused");
  assert.equal((await dispatch("edit_file", 2)).status, "refused");
  assert.equal((await state())?.stallStreak, 0);

  const refusals = await Promise.all(Array.from({ length: 10 }, () => dispatch("read_file", 1)));
  assert.ok(refusals.every((decision) => decision.status === "refused" && decision.stallStreak === 1));
  assert.equal(await service.completeEpisodeTool(episode, read.ticket, "edited"), false);
  assert.equal(await service.completeEpisodeTool(episode, read.ticket, "success"), true);
  assert.equal(await service.completeEpisodeTool(episode, read.ticket, "edited"), false);
  assert.equal((await state())?.stallStreak, 1);

  await open(2);
  await assert.rejects(() => open(1), /cannot be opened/u);
  assert.equal((await dispatch("read_file", 1)).status, "refused");
  assert.equal((await state())?.stallStreak, 1);
  const edit = await dispatch("edit_file", 2);
  assert.equal(edit.status, "admitted");
  if (edit.status !== "admitted") throw new Error("Expected the edit ticket.");
  assert.equal((await dispatch("read_file", 2)).status, "refused");
  assert.equal((await state())?.stallStreak, 2);
  assert.equal(await service.completeEpisodeTool(episode, edit.ticket, "edited"), true);
  assert.equal(await service.completeEpisodeTool(episode, edit.ticket, "edited"), false);
  assert.equal((await dispatch("edit_file", 2)).status, "refused");
  assert.equal((await state())?.stallStreak, 0, "a counted turn cannot count again after an edit");

  for (let turn = 3; turn <= 10; turn++) {
    await open(turn);
    const result = await dispatch("read_file", turn);
    assert.equal(result.status, turn === 10 ? "aborted" : "refused");
    assert.equal((await state())?.stallStreak, turn - 2);
  }
  await assert.rejects(() => open(11), /cannot be opened/u);
  assert.equal(await service.completeEpisodeTool(episode, edit.ticket, "edited"), false);
  assert.equal((await state())?.aborted, true);
});

test("#3422/#3424 SubagentGuardService enforces Token-0 tool lock, phase caps, run_pytest edit_epoch dedup, reasoning replay, atomic batch edit, and 180s Verify-Loop", async () => {
  const logs: string[] = [];
  const service = createSubagentGuardService({ logger: createSilentLogger(logs) });

  const turn0Tools = JSON.stringify([
    { type: "function", function: { name: "read_file", parameters: { type: "object" } } },
    { type: "function", function: { name: "run_pytest", parameters: { type: "object" } } },
    { type: "function", function: { name: "edit_files_batch", parameters: { type: "object" } } },
  ]);

  const started = await service.startEpisode({
    episodeId: "ep-1",
    workspacePath: "/repo/b",
    turnZeroToolsJson: turn0Tools,
    phases: [
      { name: "explore", maxDispatches: 3, toolCaps: { read_file: 2, run_pytest: 2, edit_files_batch: 0 } },
      { name: "patch", maxDispatches: 5, toolCaps: { read_file: 2, run_pytest: 3, edit_files_batch: 2 } },
    ],
    editTools: ["edit_files_batch"],
  });
  assert.match(started.toolsSha256, /^[0-9a-f]{64}$/);

  // FM #78: reordered JSON keys stay valid and return canonical Token-0 string; mutated schema throws.
  const canonical = await service.resolveToolsForTurn(
    "ep-1",
    JSON.stringify([
      { function: { parameters: { type: "object" }, name: "read_file" }, type: "function" },
      { type: "function", function: { name: "run_pytest", parameters: { type: "object" } } },
      { type: "function", function: { name: "edit_files_batch", parameters: { type: "object" } } },
    ]),
  );
  assert.equal(canonical.includes("run_pytest"), true);
  await assert.rejects(
    () => service.resolveToolsForTurn("ep-1", JSON.stringify([{ name: "read_file" }])),
    /schema changed after turn zero/,
  );

  // Phase cap blocks edit_files_batch in explore phase.
  const editSchema = z.strictObject({ batch: z.string() });
  const blockedInExplore = await service.dispatchEpisodeTool("ep-1", "edit_files_batch", '{"batch":"x"}', editSchema);
  assert.equal(blockedInExplore.status, "refused");
  assert.equal(await service.resolveEpisodeTemperature("ep-1", 0), 0.25);

  // FM #77: run_pytest argument deduplication within an edit_epoch, reset after "edited".
  const pytestSchema = z.strictObject({ suite: z.string(), fast: z.boolean() });
  const testCall1 = await service.dispatchEpisodeTool("ep-1", "run_pytest", '{"suite":"unit","fast":true}', pytestSchema);
  assert.equal(testCall1.status, "admitted");
  const testCallDup = await service.dispatchEpisodeTool("ep-1", "run_pytest", '{"fast":true,"suite":"unit"}', pytestSchema);
  assert.equal(testCallDup.status, "refused");
  if (testCall1.status === "admitted") {
    assert.equal(await service.completeEpisodeTool("ep-1", testCall1.ticket, "success"), true);
  }

  assert.equal(await service.advanceEpisodePhase("ep-1", "patch"), true);
  const editPermit = await service.dispatchEpisodeTool("ep-1", "edit_files_batch", '{"batch":"1"}', editSchema);
  assert.equal(editPermit.status, "admitted");
  if (editPermit.status === "admitted") {
    assert.equal(await service.completeEpisodeTool("ep-1", editPermit.ticket, "edited"), true);
  }
  assert.equal((await service.getEpisodeState("ep-1"))?.editEpoch, 1);
  assert.equal(await service.resolveEpisodeTemperature("ep-1", 0), 0);

  const testCallAfterEdit = await service.dispatchEpisodeTool("ep-1", "run_pytest", '{"suite":"unit","fast":true}', pytestSchema);
  assert.equal(testCallAfterEdit.status, "admitted");

  // FM #76: intra-episode reasoning_content preserved, cross-turn stripped & <think> sanitized.
  const replayMsgs = [{ content: "<think>scratch</think>Final answer", reasoning_content: "trace-1" }];
  assert.deepEqual(await service.prepareReplayMessages(replayMsgs, true), replayMsgs);
  assert.deepEqual(await service.prepareReplayMessages(replayMsgs, false), [{ content: "Final answer" }]);

  // Atomic multi-file batch edit staging and commit-failure rollback.
  const initialFiles = new Map([
    ["src/a.ts", "export const a = 1;\n"],
    ["src/b.ts", "export const b = 2;\n"],
  ]);
  const failedCommit = await service.stageAndApplyBatchEdit({
    episodeId: "ep-1",
    files: initialFiles,
    edits: [
      { path: "src/a.ts", search: "a = 1", replace: "a = 10" },
      { path: "src/b.ts", search: "b = 2", replace: "b = 20" },
    ],
    validateAst: () => true,
    commitFiles: async () => {
      throw new Error("disk full during rename");
    },
  });
  assert.equal(failedCommit.ok, false);
  if (!failedCommit.ok) {
    assert.equal(failedCommit.reason, "commit-failed");
    assert.equal(failedCommit.rolledBack, true);
  }
  assert.equal(initialFiles.get("src/a.ts"), "export const a = 1;\n");

  const committed = new Map<string, string>();
  const goodEdit = await service.stageAndApplyBatchEdit({
    episodeId: "ep-1",
    files: initialFiles,
    rawTrailingEdits: [
      "src/a.ts",
      "<<<<<<< SEARCH",
      "a = 1",
      "=======",
      "a = 10",
      ">>>>>>> REPLACE",
    ].join("\n"),
    validateAst: () => true,
    commitFiles: async (nextFiles) => {
      for (const [k, v] of nextFiles) committed.set(k, v);
    },
  });
  assert.equal(goodEdit.ok, true);
  assert.equal(committed.get("src/a.ts"), "export const a = 10;\n");

  // FM #71: 180 s Verify-Loop (K <= 3): base assertion-failed -> patch pass -> verified.
  const baseSha = "a".repeat(40);
  const patchSha = "b".repeat(40);
  const checkSha = "c".repeat(64);
  const baseReq = await service.beginVerifyLoop({
    episodeId: "ep-1",
    baseSha,
    startMs: 10_000,
    nowMs: 10_500,
    patchSha,
    checkSha256: checkSha,
  });
  assert.equal(baseReq.kind, "run-base");
  if (baseReq.kind === "run-base") {
    const patchReq = await service.reportVerifyOutcome("ep-1", 20_000, baseReq.ticket, {
      revision: baseSha,
      checkSha256: checkSha,
      cleanCheckout: true,
      result: "assertion-failed",
      assertionsRan: 4,
    });
    assert.equal(patchReq.kind, "run-patch");
    if (patchReq.kind === "run-patch") {
      const verified = await service.reportVerifyOutcome("ep-1", 30_000, patchReq.ticket, {
        revision: patchSha,
        checkSha256: checkSha,
        cleanCheckout: true,
        result: "pass",
        assertionsRan: 4,
      });
      assert.equal(verified.kind, "verified");
      assert.equal(verified.remainingMs, 160_000);
    }
  }
  assert.deepEqual(service.evaluateRepoTestVerdict(4, 0, 0), { repo_tests_ran: 4, repo_tests_ok: true });
});

test("#3400/#3401/#3396 McpSkillAndProfileService coordinates skills, hooks, FIFO reads, OSC7577, classify, notices, and profiles", async () => {
  const logs: string[] = [];
  const emittedNotices: WorkspaceNoticeEvent[] = [];
  const emittedDialogs: WorkspaceBlockedDialogEvent[] = [];

  const service = createMcpSkillAndProfileService({
    logger: createSilentLogger(logs),
    onTranscriptNotice: (ev) => {
      emittedNotices.push(ev);
    },
    onBlockedDialog: (ev) => {
      emittedDialogs.push(ev);
    },
  });

  // #3400: slash-menu registration & collision quarantine
  const menu = await service.registerSlashMenuSkills({
    workspacePath: "/repo/cli",
    localSkills: [
      { name: "commit", description: "Create commit" },
      { name: "clash", description: "First" },
      { name: "clash", description: "Second" },
    ],
    mcpSkills: [
      { server: "github", skill: "review-pr", description: "Review PR" },
      { server: "linear", skill: "triage", description: "Triage" },
      { server: "linear", skill: "triage", description: "Duplicate" },
    ],
  });
  assert.deepEqual(
    menu.entries.map((e) => e.slashCommand),
    ["/commit", "/github:review-pr"],
  );
  assert.equal(menu.collisions.length, 2);
  assert.equal((await service.getSlashMenu({ workspacePath: "/repo/cli" })).entries.length, 2);

  // #3400: fail-closed PreSkillShellCommand hook enforcement
  await service.registerPreSkillHook({
    id: "guard-rm",
    evaluate: (input) =>
      input.command === "rm"
        ? { decision: "deny", reason: "Destructive rm blocked" }
        : { decision: "allow" },
  });
  const allowedHook = await service.evaluatePreSkillShellCommand({
    skillId: "github:review-pr",
    command: "gh",
    args: ["pr", "view"],
    cwd: "/repo/cli",
  });
  assert.equal(allowedHook.allowed, true);
  const deniedHook = await service.evaluatePreSkillShellCommand({
    skillId: "commit",
    command: "rm",
    args: ["-rf", "/"],
    cwd: "/repo/cli",
  });
  assert.equal(deniedHook.allowed, false);
  assert.match(deniedHook.reason, /Destructive rm blocked/);

  // #3400: bounded FIFO reader + regular file read + persistence notice
  assert.equal(DEFAULT_FIFO_READ_TIMEOUT_MS, 20_000);
  const tempRoot = await mkdtemp(join(tmpdir(), "orvlet-seat5-service-"));
  try {
    const regularFile = join(tempRoot, "note.txt");
    await writeFile(regularFile, "hello-council", "utf8");
    assert.equal(await service.readBoundedPipeOrFile(regularFile), "hello-council");

    const fifoPath = join(tempRoot, "unwritten.fifo");
    await new Promise<void>((resolveMkfifo, rejectMkfifo) => {
      const child = spawn("mkfifo", [fifoPath], { stdio: "ignore" });
      child.once("error", rejectMkfifo);
      child.once("exit", (code) =>
        code === 0 ? resolveMkfifo() : rejectMkfifo(new Error(`mkfifo exited ${code}`)),
      );
    });
    await assert.rejects(
      () => service.readBoundedPipeOrFile(fifoPath, { timeoutMs: 60 }),
      (error) => error instanceof FifoReadTimeoutError && error.timeoutMs === 60,
    );

    const saveNotice = await service.emitPersistenceNotice({
      kind: "partial_save",
      sessionId: "sess-1",
      affectedCount: 2,
      failedArtifacts: ["trace.json"],
    });
    assert.equal(saveNotice.severity, "warning");
    assert.equal(service.listPersistenceNotices().length, 1);

    // #3401: OSC 7577 resume codec + child env scrubbing + models.classify + 4-way notices + blockedKind
    const osc = service.encodeOsc7577Resume({
      sessionId: "sess-42",
      profile: "strict",
      toolRestrictions: ["read_file", "grep"],
      cwd: "/repo/cli",
      tokenPresent: true,
    });
    assert.deepEqual(service.decodeOsc7577Resume(osc), {
      sessionId: "sess-42",
      profile: "strict",
      toolRestrictions: ["read_file", "grep"],
      cwd: "/repo/cli",
      tokenPresent: true,
    });
    const scrubbedEnv = service.scrubChildProcessOsc7577Env({
      PATH: "/usr/bin",
      OSC7577_TOKEN: "secret-resume-token",
      osc7577_token: "lower-secret",
    });
    assert.deepEqual(scrubbedEnv, { PATH: "/usr/bin" });

    const classified = service.normalizeModelClassification(
      { text: "Fix login crash", labels: ["bug", "feature", "docs"] },
      { responseId: "cls-1", model: "qwen3-0.6b", scores: { bug: 9, feature: 1, docs: 0 } },
    );
    assert.equal(classified.topLabel, "bug");
    assert.equal(classified.normalizedScores[0]?.score, 0.9);

    const noticeEv = await service.classifyAndEmitNotice(
      { workspacePath: "/repo/cli" },
      { code: "APPROVAL_PENDING", message: "Please approve tool run", requiresUserAction: true },
    );
    assert.equal(noticeEv.severity, "action_required");
    assert.equal(emittedNotices.length, 1);
    assert.deepEqual(
      service.migrateLegacyNoticePreferences({ showCacheNotices: false, showTranscriptNotices: true }),
      { cacheMisses: false, cacheWarming: false, compactionCosts: true, reasoningDrops: true },
    );

    await service.emitBlockedDialog(
      { workspacePath: "/repo/cli" },
      { blockedKind: "owner_prerequisite", title: "Owner action needed", detail: "Approve keychain access", canRetry: true },
    );
    assert.equal(emittedDialogs[0]?.descriptor.blockedKind, "owner_prerequisite");
    assert.equal(service.listBlockedDialogs({ workspacePath: "/repo/cli" }).length, 1);

    // Pi-style alias `permission` normalizes to canonical `approval` on emission.
    await service.emitBlockedDialog(
      { workspacePath: "/repo/cli" },
      { blockedKind: "permission", title: "Approve tool run", detail: "Waiting for permission." },
    );
    assert.equal(emittedDialogs[1]?.descriptor.blockedKind, "approval");

    // #3396: engine profile routing + signed provenance receipts (zero secret logging)
    const hmacSecret = "super-secret-hmac-key-never-log";
    const fastInteractive = await service.resolveProfile({
      workload: "interactive_coding",
      issuedAt: "2026-11-30T15:00:00.000Z",
      signingSecret: hmacSecret,
    });
    assert.equal(fastInteractive.ok, true);
    if (fastInteractive.ok) {
      assert.equal(fastInteractive.profile, "fast");
      assert.equal(service.verifyProfileReceipt(fastInteractive.receipt, hmacSecret).valid, true);
    }
    const silentFastBlocked = await service.resolveProfile({
      workload: "sealed_eval",
      explicitOverride: "fast",
    });
    assert.equal(silentFastBlocked.ok, false);
    assert.equal(logs.join("\n").includes(hmacSecret), false);

  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("#3410/#3424/#3403 edge cases: token/wall-clock trips, Verify-Loop 180s timeout, middle observation compaction, and audit cap", async () => {
  const importSvc = createSessionImportGuardService({ maxAuditEvents: 2 });
  for (let i = 0; i < 3; i++) {
    await importSvc.importExternalSession({
      workspacePath: "/repo/c",
      source: JSON.stringify({ messages: [{ role: "user", content: `msg-${i}` }] }),
    });
  }
  assert.equal((await importSvc.listAuditEvents({ workspacePath: "/repo/c" })).length, 2);

  const guardSvc = createSubagentGuardService();
  const trips: string[] = [];
  await guardSvc.startSubagentBreaker({
    subagentRunId: "sub-tok",
    workspacePath: "/repo/c",
    limits: { maxTurns: 5, maxTokens: 50, maxWallClockMs: 5_000, repeatedFailureLimit: 2, failureWindow: 4 },
    startMs: 0,
    onTrip: (n) => {
      trips.push(`${n.subagentRunId}:${n.decision.reason}`);
    },
  });
  await guardSvc.startSubagentBreaker({
    subagentRunId: "sub-wall",
    workspacePath: "/repo/c",
    limits: { maxTurns: 5, maxTokens: 500, maxWallClockMs: 1_000, repeatedFailureLimit: 2, failureWindow: 4 },
    startMs: 0,
    onTrip: (n) => {
      trips.push(`${n.subagentRunId}:${n.decision.reason}`);
    },
  });

  assert.equal((await guardSvc.observeSubagentEvent("sub-tok", { type: "tokens", nowMs: 10, input: 30, output: 20 })).status, "ok");
  assert.equal((await guardSvc.observeSubagentEvent("sub-tok", { type: "tokens", nowMs: 20, input: 1, output: 0 })).status, "tripped");
  assert.equal((await guardSvc.observeSubagentEvent("sub-wall", { type: "tick", nowMs: 1_000 })).status, "tripped");
  assert.deepEqual(trips, ["sub-tok:token-limit", "sub-wall:wall-clock-limit"]);
  assert.equal(await guardSvc.disposeSubagentBreaker("sub-tok"), true);
  assert.equal(await guardSvc.getSubagentBreakerStatus("sub-tok"), null);

  const compacted = await guardSvc.compactObservations([
    { role: "tool", content: "A".repeat(30_000) },
    { role: "tool", content: "B".repeat(30_000) },
    { role: "tool", content: "C".repeat(30_000) },
  ]);
  const totalToolChars = compacted.reduce((acc, m) => acc + m.content.length, 0);
  assert.equal(totalToolChars <= 72_000, true);
  assert.equal(compacted[1]?.content.includes("[Observation text omitted]"), true);

  await guardSvc.startEpisode({
    episodeId: "ep-timeout",
    workspacePath: "/repo/c",
    turnZeroToolsJson: JSON.stringify([{ name: "edit_file" }]),
    phases: [{ name: "patch", maxDispatches: 1, toolCaps: { edit_file: 1 } }],
    editTools: ["edit_file"],
  });
  await guardSvc.beginVerifyLoop({
    episodeId: "ep-timeout",
    baseSha: "1".repeat(40),
    startMs: 1_000,
    nowMs: 1_000,
    patchSha: "2".repeat(40),
    checkSha256: "3".repeat(64),
  });
  const timedOut = await guardSvc.tickVerifyLoop("ep-timeout", 181_000);
  assert.equal(timedOut?.kind, "timed-out");
  assert.equal(await guardSvc.disposeEpisode("ep-timeout"), true);
});

