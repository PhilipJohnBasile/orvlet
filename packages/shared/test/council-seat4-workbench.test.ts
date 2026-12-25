// Run with: pnpm exec tsx --test packages/shared/test/council-seat4-workbench.test.ts
// Exhaustive pure-CPU behavioral tests for Seat 4 workbench differentiators
// (ledger rows #3402, #3404, #3406, #3407, #3408, #3411).

import assert from "node:assert/strict";
import test from "node:test";
import {
  applyComposerInput,
  buildPrDiffExpansionKey,
  createComposerReclaimState,
  createWebFetchPermissionStore,
  evaluateAutoUnarchive,
  evaluateWebFetchPermission,
  filterLoginShellCliEnv,
  grantAlwaysAllowWebFetch,
  isPrDiffFileExpanded,
  normalizePlainTextComposerInput,
  normalizeWebFetchOrigin,
  reclaimComposerOnEscape,
  reconcilePrDiffRefresh,
  recordAutomationRunOutcome,
  recordPendingTurnActivity,
  revokeWebFetchOrigin,
  selectDueAutomations,
  serializeChatTable,
  setPrDiffFileExpanded,
  stashEditedQueuedMessage,
  submitComposerDraft,
  updateComposerDraft,
  validateNetBirdPeerAddress,
  type ScheduledAutomationRecord,
} from "../src/workbench/composer-reclaim-and-scoping.js";
import {
  createInitialPowerGovernorState,
  evaluatePowerBudget,
  isWithinOvernightWindow,
  normalizePowerGovernorConfig,
} from "../src/workbench/power-budget-governor.js";
import {
  buildPromptTurnSnapshot,
  inspectPromptCacheBreak,
  inspectPromptCacheTimeline,
} from "../src/workbench/prompt-cache-inspector.js";
import {
  appendTrajectoryCheckpoint,
  createTrajectoryStore,
  diffTrajectoryBranches,
  forkTrajectoryAtTurn,
  getBranchLineage,
  scrubTrajectoryToTurn,
} from "../src/workbench/trajectory-time-travel.js";
import {
  DEFAULT_CLOUD_REFERENCE_RATE_CARDS,
  aggregateCloudSavingsMeter,
  computeCloudSavingsTotals,
  evaluateSessionZeroEgressBadge,
  parseUnifiedGitDiff,
  runOfflineDiffReview,
  type SessionEgressRecord,
} from "../src/workbench/zero-egress-and-savings.js";

// ---------------------------------------------------------------------------
// #3402 & #3404: Composer reclaim, web-fetch scoping, automations, T3 ergonomics
// ---------------------------------------------------------------------------

test("#3402 Esc-to-reclaim restores submitted text and image attachments before first token/tool", () => {
  const initial = createComposerReclaimState({
    text: "Fix the sidebar scroll jitter",
    attachments: [{ id: "img-1", kind: "image", name: "bug.png", mimeType: "image/png", sizeBytes: 42_000 }],
  });
  const submitted = submitComposerDraft(initial, "turn-1", 1_000, "active");
  assert.equal(submitted.draft.text, "");
  assert.equal(submitted.draft.attachments.length, 0);

  const reclaimed = reclaimComposerOnEscape(submitted);
  assert.equal(reclaimed.reclaimed, true);
  assert.equal(reclaimed.reclaimedTurnId, "turn-1");
  assert.equal(reclaimed.cancelRequested, true);
  assert.equal(reclaimed.state.draft.text, "Fix the sidebar scroll jitter");
  assert.equal(reclaimed.state.draft.attachments.length, 1);
  assert.equal(reclaimed.state.draft.attachments[0]?.name, "bug.png");
  assert.equal(reclaimed.state.pending, null);
});

test("#3402 Esc-to-reclaim preserves unsaved composer edits and blocks after assistant activity", () => {
  const submitted = submitComposerDraft(
    createComposerReclaimState({ text: "First prompt", attachments: [] }),
    "turn-2",
    2_000,
    "active",
  );
  const withUnsaved = updateComposerDraft(submitted, { text: "Unsaved follow-up draft", attachments: [] });
  const blockedUnsaved = reclaimComposerOnEscape(withUnsaved);
  assert.equal(blockedUnsaved.reclaimed, false);
  assert.equal(blockedUnsaved.reason, "unsaved_composer_edits");
  assert.equal(blockedUnsaved.state.draft.text, "Unsaved follow-up draft");

  const withToken = recordPendingTurnActivity(submitted, "turn-2", "token");
  const blockedToken = reclaimComposerOnEscape(withToken);
  assert.equal(blockedToken.reclaimed, false);
  assert.equal(blockedToken.reason, "assistant_already_started");
  assert.equal(blockedToken.cancelRequested, true);

  const withTool = recordPendingTurnActivity(submitted, "turn-2", "tool_call");
  const blockedTool = reclaimComposerOnEscape(withTool);
  assert.equal(blockedTool.reclaimed, false);
  assert.equal(blockedTool.reason, "assistant_already_started");

  const idle = reclaimComposerOnEscape(createComposerReclaimState());
  assert.equal(idle.reclaimed, false);
  assert.equal(idle.reason, "no_pending_turn");
  assert.equal(idle.cancelRequested, false);
});

test("#3402/#3404 queued reclaim and stashing edited queued message cancel stale queued sends", () => {
  const queued = submitComposerDraft(
    createComposerReclaimState({ text: "Queued message", attachments: [{ id: "img-q", kind: "image", name: "shot.png" }] }),
    "turn-q1",
    3_000,
    "queued",
  );
  const reclaimed = reclaimComposerOnEscape(queued);
  assert.equal(reclaimed.reclaimed, true);
  assert.deepEqual(reclaimed.state.cancelledQueueTurnIds, ["turn-q1"]);

  const queued2 = submitComposerDraft(
    createComposerReclaimState({ text: "Old queued", attachments: [] }),
    "turn-q2",
    4_000,
    "queued",
  );
  const stashed = stashEditedQueuedMessage(queued2, { text: "Edited replacement draft", attachments: [] });
  assert.equal(stashed.pending, null);
  assert.equal(stashed.draft.text, "Edited replacement draft");
  assert.deepEqual(stashed.cancelledQueueTurnIds, ["turn-q2"]);
});

test("#3402 per-site Always Allow web-fetch scoping normalizes origins, rejects wildcards/bad schemes, and supports revoke", () => {
  assert.deepEqual(normalizeWebFetchOrigin("https://Docs.Example.COM:443/guide?tab=1#top"), {
    ok: true,
    origin: "https://docs.example.com",
    protocol: "https:",
    host: "docs.example.com",
    port: "",
  });
  assert.equal(normalizeWebFetchOrigin("http://example.com:8080/a").ok, true);
  assert.equal(normalizeWebFetchOrigin("*").ok, false);
  assert.equal(normalizeWebFetchOrigin("https://*.example.com").ok, false);
  assert.equal(normalizeWebFetchOrigin("file:///etc/passwd").ok, false);
  assert.equal(normalizeWebFetchOrigin("javascript:alert(1)").ok, false);
  assert.equal(normalizeWebFetchOrigin("https://user:pass@example.com").ok, false);
  assert.equal(normalizeWebFetchOrigin("not a url").ok, false);

  let store = createWebFetchPermissionStore();
  const grant = grantAlwaysAllowWebFetch(store, "https://docs.example.com/v1/api", 100, "user");
  assert.equal(grant.ok, true);
  assert.equal(grant.origin, "https://docs.example.com");
  store = grant.store;

  const sameSite = evaluateWebFetchPermission(store, "https://docs.example.com/other/page", 200);
  assert.equal(sameSite.allowed, true);
  assert.equal(sameSite.matchedOrigin, "https://docs.example.com");
  store = sameSite.store;

  // Never grants sibling subdomain, scheme downgrade, or custom port.
  assert.equal(evaluateWebFetchPermission(store, "https://evil.docs.example.com/", 210).allowed, false);
  assert.equal(evaluateWebFetchPermission(store, "http://docs.example.com/", 220).allowed, false);
  assert.equal(evaluateWebFetchPermission(store, "https://docs.example.com:8443/", 230).allowed, false);

  const rejectedGrant = grantAlwaysAllowWebFetch(store, "https://*.example.com", 240);
  assert.equal(rejectedGrant.ok, false);
  store = rejectedGrant.store;

  const revoked = revokeWebFetchOrigin(store, "https://docs.example.com/any", 300);
  assert.equal(revoked.revoked, true);
  store = revoked.store;
  assert.equal(evaluateWebFetchPermission(store, "https://docs.example.com/v1/api", 400).allowed, false);
  assert.ok(store.audit.length >= 4);
});

test("#3402 resilient scheduled automations isolate failures, hard-kill timeouts, and auto-unarchive sessions", () => {
  const baseSchedules: readonly ScheduledAutomationRecord[] = [
    { id: "healthy-a", enabled: true, intervalMs: 60_000, nextRunAtMs: 1_000, consecutiveFailures: 0, backoffMs: 0, deadLetters: [] },
    { id: "flaky-b", enabled: true, intervalMs: 60_000, nextRunAtMs: 1_000, consecutiveFailures: 0, backoffMs: 0, deadLetters: [] },
    { id: "broken-c", enabled: true, intervalMs: 60_000, nextRunAtMs: 1_000, consecutiveFailures: 0, backoffMs: 0, deadLetters: [] },
  ];

  // Timeout hard-kills and backs off flaky-b without blocking healthy-a.
  let next = recordAutomationRunOutcome(
    baseSchedules,
    "flaky-b",
    { ok: false, kind: "timeout_hard_killed", message: "Command timed out after 30s and was terminated." },
    1_000,
    { baseBackoffMs: 30_000, maxBackoffMs: 300_000 },
  );
  const flaky1 = next.find((s) => s.id === "flaky-b");
  assert.equal(flaky1?.enabled, true);
  assert.equal(flaky1?.consecutiveFailures, 1);
  assert.equal(flaky1?.backoffMs, 30_000);
  assert.equal(flaky1?.deadLetters[0]?.hardKilled, true);

  // Second failure doubles exponential backoff (60_000 -> 120_000 on 3rd).
  next = recordAutomationRunOutcome(
    next,
    "flaky-b",
    { ok: false, kind: "transient_error", message: "Temporary RPC failure" },
    61_000,
    { baseBackoffMs: 30_000, maxBackoffMs: 300_000 },
  );
  assert.equal(next.find((s) => s.id === "flaky-b")?.backoffMs, 60_000);

  // Invalid directory pauses ONLY broken-c.
  next = recordAutomationRunOutcome(
    next,
    "broken-c",
    { ok: false, kind: "invalid_directory", message: "Workspace directory removed." },
    1_000,
  );
  assert.equal(next.find((s) => s.id === "broken-c")?.enabled, false);
  assert.equal(next.find((s) => s.id === "broken-c")?.pausedReason, "invalid_directory");

  // Healthy schedule remains due right at t=1_000.
  const due = selectDueAutomations(next, 1_000);
  assert.deepEqual(due.map((s) => s.id), ["healthy-a"]);

  // Recovery resets consecutive failures and backoff.
  next = recordAutomationRunOutcome(next, "flaky-b", { ok: true }, 150_000);
  assert.equal(next.find((s) => s.id === "flaky-b")?.consecutiveFailures, 0);
  assert.equal(next.find((s) => s.id === "flaky-b")?.backoffMs, 0);

  // Auto-unarchive policy.
  assert.equal(evaluateAutoUnarchive({ id: "s1", archived: true }, "incoming_reply").shouldUnarchive, true);
  assert.equal(evaluateAutoUnarchive({ id: "s1", archived: true }, "skill").shouldUnarchive, true);
  assert.equal(evaluateAutoUnarchive({ id: "s1", archived: true }, "shell_command").shouldUnarchive, true);
  assert.equal(evaluateAutoUnarchive({ id: "s1", archived: true }, "read_only_inspect").shouldUnarchive, false);
  assert.equal(evaluateAutoUnarchive({ id: "s2", archived: false }, "user_message").shouldUnarchive, false);
});

test("#3404 structured chat table serializer supports TSV, RFC-4180 CSV, and aligned Markdown", () => {
  const headers = ["Model", "Notes", "Score"];
  const rows = [
    ["Wisp-2.1", "fast, \"local\"\nready", "96.1"],
    ["Qwen3.5", "a|b\tcell", "91.0"],
  ];

  const tsv = serializeChatTable(headers, rows, "tsv");
  assert.equal(tsv.split("\n")[1], "Wisp-2.1\tfast, \"local\" ready\t96.1");
  assert.equal(tsv.split("\n")[2], "Qwen3.5\ta|b cell\t91.0");

  const csv = serializeChatTable(headers, rows, "csv");
  assert.ok(csv.includes("\r\n"));
  assert.ok(csv.includes("\"fast, \"\"local\"\"\nready\""));

  const md = serializeChatTable(headers, rows, "markdown");
  const mdLines = md.split("\n");
  assert.equal(mdLines.length, 4);
  assert.ok(mdLines[1]?.startsWith("| ---"));
  assert.ok(mdLines[3]?.includes("a\\|b"));
  assert.equal(mdLines[0]?.length, mdLines[1]?.length);
  assert.equal(mdLines[0]?.length, mdLines[2]?.length);
});

test("#3404 plain-text composer mode disables wrapping and auto-list formatting", () => {
  assert.equal(normalizePlainTextComposerInput("a\r\nb\u200Bc"), "a\nb\u200Bc".replace("\u200B", ""));

  const plainWrap = applyComposerInput({ text: "hello world", selectionStart: 0, selectionEnd: 5, mode: "plain_text" }, "*");
  assert.equal(plainWrap.text, "* world");

  const mdWrap = applyComposerInput({ text: "hello world", selectionStart: 0, selectionEnd: 5, mode: "markdown" }, "*");
  assert.equal(mdWrap.text, "*hello* world");

  const plainList = applyComposerInput({ text: "- item one", selectionStart: 10, selectionEnd: 10, mode: "plain_text" }, "\n");
  assert.equal(plainList.text, "- item one\n");

  const mdList = applyComposerInput({ text: "1. item one", selectionStart: 11, selectionEnd: 11, mode: "markdown" }, "\n");
  assert.equal(mdList.text, "1. item one\n2. ");
});

test("#3404 persistent PR diff expansion, login-shell CLI env allowlist, and NetBird peer validation", () => {
  let expansion = setPrDiffFileExpanded({}, { repo: "Org/Orvlet", prNumber: 42, filePath: "./src\\a.ts" }, true);
  expansion = setPrDiffFileExpanded(expansion, { repo: "org/orvlet", prNumber: 42, filePath: "src/b.ts" }, false);
  expansion = setPrDiffFileExpanded(expansion, { repo: "org/orvlet", prNumber: 99, filePath: "src/other.ts" }, true);
  assert.equal(buildPrDiffExpansionKey({ repo: "Org/Orvlet", prNumber: 42, filePath: "./src\\a.ts" }), "org/orvlet#42:src/a.ts");
  assert.equal(isPrDiffFileExpanded(expansion, { repo: "org/orvlet", prNumber: 42, filePath: "src/a.ts" }), true);

  const refreshed = reconcilePrDiffRefresh(expansion, "org/orvlet", 42, ["src/a.ts", "src/c.ts"]);
  assert.equal(isPrDiffFileExpanded(refreshed, { repo: "org/orvlet", prNumber: 42, filePath: "src/a.ts" }), true);
  assert.equal(isPrDiffFileExpanded(refreshed, { repo: "org/orvlet", prNumber: 42, filePath: "src/b.ts" }, true), true);
  assert.equal(isPrDiffFileExpanded(refreshed, { repo: "org/orvlet", prNumber: 99, filePath: "src/other.ts" }), true);

  const envFiltered = filterLoginShellCliEnv({
    GH_CONFIG_DIR: "/Users/dev/.config/gh",
    GLAB_CONFIG_DIR: "/Users/dev/.config/glab-cli",
    AZURE_CONFIG_DIR: "/Users/dev/.azure",
    GH_TOKEN: "ghp_super_secret_should_never_forward",
    OPENAI_API_KEY: "sk-secret-key",
    AWS_SECRET_ACCESS_KEY: "aws-secret",
    RANDOM_UNLISTED: "ignored",
  });
  assert.deepEqual(envFiltered.forwarded, {
    AZURE_CONFIG_DIR: "/Users/dev/.azure",
    GH_CONFIG_DIR: "/Users/dev/.config/gh",
    GLAB_CONFIG_DIR: "/Users/dev/.config/glab-cli",
  });
  assert.deepEqual(envFiltered.strippedSecretKeys, ["AWS_SECRET_ACCESS_KEY", "GH_TOKEN", "OPENAI_API_KEY"]);
  assert.deepEqual(envFiltered.ignoredKeys, ["RANDOM_UNLISTED"]);

  const nbIp = validateNetBirdPeerAddress({ address: "100.88.12.4", interfaceName: "wt0", port: 51820, cidrRoute: "100.64.0.0/10" });
  assert.equal(nbIp.valid, true);
  assert.equal(nbIp.kind, "cgnat_ipv4");
  assert.equal(nbIp.isNetBirdInterface, true);
  assert.equal(validateNetBirdPeerAddress({ address: "fd12:3456:789a::1", interfaceName: "netbird0" }).kind, "ula_ipv6");
  assert.equal(validateNetBirdPeerAddress({ address: "mac-studio.netbird.cloud" }).kind, "netbird_fqdn");
  assert.equal(validateNetBirdPeerAddress({ address: "192.168.1.50" }).valid, false);
  assert.equal(validateNetBirdPeerAddress({ address: "100.128.0.1" }).valid, false);
  assert.equal(validateNetBirdPeerAddress({ address: "100.88.12.4", port: 99_999 }).valid, false);
  assert.equal(validateNetBirdPeerAddress({ address: "100.88.12.4", cidrRoute: "invalid-cidr" }).valid, false);
});

// ---------------------------------------------------------------------------
// #3406: Battery, Thermal & Overnight Power-Budget Governor
// ---------------------------------------------------------------------------

test("#3406 AC-vs-battery auto-downshift, Low Power Mode, and thermal derating", () => {
  const initial = createInitialPowerGovernorState();
  const acPerf = evaluatePowerBudget({ powerSource: "ac", batteryPercent: 100, thermalState: "nominal", profile: "performance" }, initial);
  assert.equal(acPerf.mode, "active");
  assert.equal(acPerf.maxConcurrency, 4);
  assert.equal(acPerf.speculativeDecodeEnabled, true);
  assert.equal(acPerf.recommendedModelTier, "frontier_heavy");
  assert.equal(acPerf.holdSleepAssertion, false);

  const batteryDown = evaluatePowerBudget({ powerSource: "battery", batteryPercent: 65, thermalState: "nominal", profile: "performance" }, acPerf.nextState);
  assert.equal(batteryDown.mode, "downshifted");
  assert.equal(batteryDown.maxConcurrency, 1);
  assert.equal(batteryDown.speculativeDecodeEnabled, false);
  assert.ok(batteryDown.quietFanPowerCapWatts <= 22);
  assert.equal(batteryDown.recommendedModelTier, "compact_efficient");

  const lowPower = evaluatePowerBudget({ powerSource: "battery", batteryPercent: 65, lowPowerMode: true, thermalState: "nominal", profile: "balanced" }, initial);
  assert.ok(lowPower.maxContextTokens <= 16_384);
  assert.ok(lowPower.quietFanPowerCapWatts <= 15);

  const thermalSerious = evaluatePowerBudget({ powerSource: "ac", batteryPercent: 100, thermalState: "serious", profile: "performance" }, initial);
  assert.equal(thermalSerious.mode, "downshifted");
  assert.equal(thermalSerious.maxConcurrency, 1);
  assert.equal(thermalSerious.speculativeDecodeEnabled, false);
});

test("#3406 battery-floor hysteresis pause/resume and AC restore override", () => {
  const cfg = normalizePowerGovernorConfig({ batteryFloor: { pauseAtOrBelowPercent: 20, resumeAtOrAbovePercent: 28 } });
  let state = createInitialPowerGovernorState();

  const paused = evaluatePowerBudget({ powerSource: "battery", batteryPercent: 20, thermalState: "nominal", profile: "balanced" }, state, cfg);
  assert.equal(paused.mode, "paused");
  assert.equal(paused.pauseReason, "battery_floor");
  assert.equal(paused.checkpointRecommended, true);
  state = paused.nextState;

  // Hysteresis: 24% and 27% remain paused on battery.
  const stillPaused = evaluatePowerBudget({ powerSource: "battery", batteryPercent: 27, thermalState: "nominal", profile: "balanced" }, state, cfg);
  assert.equal(stillPaused.mode, "paused");
  assert.equal(stillPaused.checkpointRecommended, false);
  state = stillPaused.nextState;

  // Resumes at >= 28% on battery.
  const resumedBattery = evaluatePowerBudget({ powerSource: "battery", batteryPercent: 28, thermalState: "nominal", profile: "balanced" }, state, cfg);
  assert.equal(resumedBattery.mode, "downshifted");

  // Immediate resume on AC restore even while battery is 15%.
  const resumedAc = evaluatePowerBudget({ powerSource: "ac", batteryPercent: 15, thermalState: "nominal", profile: "balanced" }, stillPaused.nextState, cfg);
  assert.equal(resumedAc.mode, "active");
});

test("#3406 thermal-critical hysteresis and overnight window sleep-assertion guard", () => {
  const initial = createInitialPowerGovernorState();
  const critical = evaluatePowerBudget({ powerSource: "ac", batteryPercent: 90, thermalState: "critical", profile: "overnight", localHour: 23, overnightApproved: true }, initial);
  assert.equal(critical.mode, "paused");
  assert.equal(critical.pauseReason, "thermal_critical");
  assert.equal(critical.holdSleepAssertion, false);
  assert.equal(critical.checkpointRecommended, true);

  // Remains paused while thermal is still serious; resumes at fair.
  const stillSerious = evaluatePowerBudget({ powerSource: "ac", batteryPercent: 90, thermalState: "serious", profile: "overnight", localHour: 23, overnightApproved: true }, critical.nextState);
  assert.equal(stillSerious.mode, "paused");
  const fairRecover = evaluatePowerBudget({ powerSource: "ac", batteryPercent: 90, thermalState: "fair", profile: "overnight", localHour: 23, overnightApproved: true }, stillSerious.nextState);
  assert.equal(fairRecover.mode, "downshifted");
  assert.equal(fairRecover.holdSleepAssertion, true);

  // Overnight window wrap-around & explicit approval guard.
  assert.equal(isWithinOvernightWindow(22, { startHour: 22, endHour: 6, allowOnBattery: true }), true);
  assert.equal(isWithinOvernightWindow(3, { startHour: 22, endHour: 6, allowOnBattery: true }), true);
  assert.equal(isWithinOvernightWindow(6, { startHour: 22, endHour: 6, allowOnBattery: true }), false);
  assert.equal(isWithinOvernightWindow(14, { startHour: 22, endHour: 6, allowOnBattery: true }), false);

  const unapproved = evaluatePowerBudget({ powerSource: "ac", batteryPercent: 100, thermalState: "nominal", profile: "overnight", localHour: 23, overnightApproved: false }, initial);
  assert.equal(unapproved.pauseReason, "overnight_unapproved");
  assert.equal(unapproved.holdSleepAssertion, false);

  const outsideWindow = evaluatePowerBudget({ powerSource: "ac", batteryPercent: 100, thermalState: "nominal", profile: "overnight", localHour: 13, overnightApproved: true }, initial);
  assert.equal(outsideWindow.pauseReason, "outside_overnight_window");
  assert.equal(outsideWindow.holdSleepAssertion, false);
});

// ---------------------------------------------------------------------------
// #3407: Visual Prompt-Cache Break Inspector
// ---------------------------------------------------------------------------

test("#3407 prompt-cache inspector reports exact hit, divergence index, prefill ms, and all break causes", () => {
  const turn1 = buildPromptTurnSnapshot("t1", [
    { kind: "system", tokens: [1, 2, 3, 4], text: "You are Orvlet." },
    { kind: "tools", tokens: [10, 11, 12, 13], text: "tools=[read,edit]" },
    { kind: "history", tokens: [20, 21, 22, 23] },
    { kind: "reasoning", tokens: [30, 31] },
    { kind: "user", tokens: [40, 41] },
  ]);

  // 1. Static prefix hit (append-only growth).
  const turn2Hit = buildPromptTurnSnapshot("t2-hit", [
    { kind: "system", tokens: [1, 2, 3, 4], text: "You are Orvlet." },
    { kind: "tools", tokens: [10, 11, 12, 13], text: "tools=[read,edit]" },
    { kind: "history", tokens: [20, 21, 22, 23] },
    { kind: "reasoning", tokens: [30, 31] },
    { kind: "user", tokens: [40, 41, 42, 43] },
  ]);
  const hitReport = inspectPromptCacheBreak(turn1, turn2Hit, { prefillTokPerSec: 1_000 });
  assert.equal(hitReport.cause, "static_hit");
  assert.equal(hitReport.firstDivergenceIndex, null);
  assert.equal(hitReport.reusedPrefixTokens, 16);
  assert.equal(hitReport.wastedReprefillTokens, 0);
  assert.equal(hitReport.wastedPrefillMs, 0);
  assert.equal(hitReport.freshlyPrefilledTokens, 2);

  // 2. Tools schema mutation at token index 5.
  const turn2Tools = buildPromptTurnSnapshot("t2-tools", [
    { kind: "system", tokens: [1, 2, 3, 4], text: "You are Orvlet." },
    { kind: "tools", tokens: [10, 99, 12, 13], text: "tools=[edit,read]" },
    { kind: "history", tokens: [20, 21, 22, 23] },
    { kind: "reasoning", tokens: [30, 31] },
    { kind: "user", tokens: [40, 41] },
  ]);
  const toolsReport = inspectPromptCacheBreak(turn1, turn2Tools, { prefillTokPerSec: 1_000 });
  assert.equal(toolsReport.cause, "tools_schema_mutation");
  assert.equal(toolsReport.firstDivergenceIndex, 5);
  assert.equal(toolsReport.reusedPrefixTokens, 5);
  assert.equal(toolsReport.wastedReprefillTokens, 11);
  assert.equal(toolsReport.wastedPrefillMs, 11);
  assert.equal(toolsReport.divergentSnippet?.previousToken, 11);
  assert.equal(toolsReport.divergentSnippet?.currentToken, 99);

  // 3. Dropped reasoning content.
  const turn2NoReason = buildPromptTurnSnapshot("t2-noreason", [
    { kind: "system", tokens: [1, 2, 3, 4], text: "You are Orvlet." },
    { kind: "tools", tokens: [10, 11, 12, 13], text: "tools=[read,edit]" },
    { kind: "history", tokens: [20, 21, 22, 23] },
    { kind: "user", tokens: [40, 41] },
  ]);
  assert.equal(inspectPromptCacheBreak(turn1, turn2NoReason).cause, "dropped_reasoning_content");

  // 4. Timestamp/nonce drift in system header.
  const tsPrev = buildPromptTurnSnapshot("ts-1", [
    { kind: "system", tokens: ["sys", "2026-11-30T10:00:00Z", "ok"], text: "Now: 2026-11-30T10:00:00Z" },
    { kind: "user", tokens: ["hi"] },
  ]);
  const tsCurr = buildPromptTurnSnapshot("ts-2", [
    { kind: "system", tokens: ["sys", "2026-11-30T10:05:00Z", "ok"], text: "Now: 2026-11-30T10:05:00Z" },
    { kind: "user", tokens: ["hi", "there"] },
  ]);
  assert.equal(inspectPromptCacheBreak(tsPrev, tsCurr).cause, "timestamp_or_nonce_drift");

  // 5. System prompt mutation & history compaction & unsegmented prefix mismatch.
  const sysMut = buildPromptTurnSnapshot("t2-sys", [
    { kind: "system", tokens: [1, 2, 777, 4], text: "You are another persona." },
    { kind: "tools", tokens: [10, 11, 12, 13] },
  ]);
  assert.equal(inspectPromptCacheBreak(turn1, sysMut).cause, "system_prompt_mutation");

  const histCompact = buildPromptTurnSnapshot("t2-compact", [
    { kind: "system", tokens: [1, 2, 3, 4], text: "You are Orvlet." },
    { kind: "tools", tokens: [10, 11, 12, 13], text: "tools=[read,edit]" },
    { kind: "history", tokens: [999] },
  ]);
  assert.equal(inspectPromptCacheBreak(turn1, histCompact).cause, "history_compaction");

  assert.equal(
    inspectPromptCacheBreak({ turnId: "raw-1", tokens: [1, 2, 3] }, { turnId: "raw-2", tokens: [1, 9, 3] }).cause,
    "prefix_mismatch",
  );

  const timeline = inspectPromptCacheTimeline([turn1, turn2Hit, turn2Tools], { prefillTokPerSec: 1_000 });
  assert.equal(timeline.reports.length, 2);
  assert.equal(timeline.breakCountByCause.static_hit, 1);
  assert.equal(timeline.breakCountByCause.tools_schema_mutation, 1);
  assert.ok(timeline.totalWastedReprefillTokens > 0);
});

// ---------------------------------------------------------------------------
// #3408: Interactive Agent Trajectory Time-Travel & Fork-Diff Replay
// ---------------------------------------------------------------------------

test("#3408 immutable trajectory store supports branching from any turn, scrubbing, and side-by-side fork diff", () => {
  let store = createTrajectoryStore("main", "Primary 27B run", 1_000);
  store = appendTrajectoryCheckpoint(store, {
    branchId: "main",
    turnId: "turn-1",
    createdAtMs: 1_100,
    gitTreeSha: "tree-1",
    promptSummary: "Inspect failing test",
    assistantSummary: "Read test file",
    toolCalls: [{ id: "tc-1", name: "read_file", argsHash: "h1", status: "ok", durationMs: 20 }],
    filePatches: [],
    promptTokens: 1_000,
    completionTokens: 200,
    latencyMs: 500,
    outcome: "in_progress",
  });
  store = appendTrajectoryCheckpoint(store, {
    branchId: "main",
    turnId: "turn-2",
    createdAtMs: 1_200,
    gitTreeSha: "tree-2",
    promptSummary: "Apply fix",
    assistantSummary: "Edited parser.ts",
    toolCalls: [{ id: "tc-2", name: "edit_file", argsHash: "h2-main", status: "ok", durationMs: 40 }],
    filePatches: [{ filePath: "src/parser.ts", status: "modified", linesAdded: 10, linesRemoved: 4, contentHash: "sha-main" }],
    promptTokens: 1_400,
    completionTokens: 300,
    latencyMs: 900,
    outcome: "fail",
  });

  // Snapshot before forking to verify strict immutability.
  const mainHeadBeforeFork = store.branches["main"]?.headTurnId;
  const turn1BeforeFork = store.checkpoints["turn-1"];

  store = forkTrajectoryAtTurn(store, {
    sourceTurnId: "turn-1",
    newBranchId: "fork-low-temp",
    label: "Compact Q8 temp=0.1 retry",
    overrideSpec: { modelId: "wisp-27b-q8", temperature: 0.1, systemPromptDelta: "Prefer minimal diff", toolPolicy: "strict_approval" },
    createdAtMs: 1_300,
  });
  store = appendTrajectoryCheckpoint(store, {
    branchId: "fork-low-temp",
    turnId: "turn-2-fork",
    createdAtMs: 1_400,
    gitTreeSha: "tree-2-fork",
    promptSummary: "Apply fix (fork)",
    assistantSummary: "Edited parser.ts and added unit test",
    toolCalls: [
      { id: "tc-2f", name: "edit_file", argsHash: "h2-fork", status: "ok", durationMs: 35 },
      { id: "tc-3f", name: "run_tests", argsHash: "h3-fork", status: "ok", durationMs: 120 },
    ],
    filePatches: [
      { filePath: "src/parser.ts", status: "modified", linesAdded: 6, linesRemoved: 2, contentHash: "sha-fork" },
      { filePath: "test/parser.test.ts", status: "added", linesAdded: 25, linesRemoved: 0, contentHash: "sha-test" },
    ],
    promptTokens: 1_200,
    completionTokens: 250,
    latencyMs: 650,
    outcome: "pass",
  });

  // Parent branch untouched.
  assert.equal(store.branches["main"]?.headTurnId, mainHeadBeforeFork);
  assert.deepEqual(store.checkpoints["turn-1"], turn1BeforeFork);
  assert.deepEqual(getBranchLineage(store, "main").map((t) => t.turnId), ["turn-1", "turn-2"]);
  assert.deepEqual(getBranchLineage(store, "fork-low-temp").map((t) => t.turnId), ["turn-1", "turn-2-fork"]);

  // Scrubbing backward & forward.
  const scrub0 = scrubTrajectoryToTurn(store, "fork-low-temp", "turn-1");
  assert.equal(scrub0.stepIndex, 0);
  assert.equal(scrub0.canStepBack, false);
  assert.equal(scrub0.canStepForward, true);
  assert.deepEqual(scrub0.cumulativeFilePatches, {});

  const scrub1 = scrubTrajectoryToTurn(store, "fork-low-temp", "turn-2-fork");
  assert.equal(scrub1.stepIndex, 1);
  assert.equal(scrub1.canStepBack, true);
  assert.equal(scrub1.canStepForward, false);
  assert.ok(scrub1.cumulativeFilePatches["src/parser.ts"]);
  assert.ok(scrub1.cumulativeFilePatches["test/parser.test.ts"]);

  // Side-by-side fork diff.
  const diff = diffTrajectoryBranches(store, "main", "fork-low-temp");
  assert.equal(diff.lcaTurnId, "turn-1");
  assert.equal(diff.divergenceTurnIndex, 1);
  assert.equal(diff.toolCallDiff.length, 2);
  assert.equal(diff.toolCallDiff[0]?.kind, "changed");
  assert.equal(diff.toolCallDiff[1]?.kind, "right_only");
  assert.equal(diff.filePatchDiff.bothDifferent.length, 1);
  assert.equal(diff.filePatchDiff.onlyRight.length, 1);
  assert.equal(diff.metricsDelta.promptTokensDelta, -200);
  assert.equal(diff.metricsDelta.latencyMsDelta, -250);
  assert.equal(diff.metricsDelta.leftOutcome, "fail");
  assert.equal(diff.metricsDelta.rightOutcome, "pass");
  assert.equal(diff.metricsDelta.outcomeChanged, true);
  assert.equal(diff.overrides.right.temperature, 0.1);

  assert.throws(() => forkTrajectoryAtTurn(store, { sourceTurnId: "missing", newBranchId: "x", label: "x", overrideSpec: {}, createdAtMs: 0 }));
});

// ---------------------------------------------------------------------------
// #3411: Zero-Egress Verification Badge, Cloud-Savings Meter & Offline Diff Review
// ---------------------------------------------------------------------------

test("#3411 zero-egress badge transitions cleanly and flips fail-closed on any outbound egress", () => {
  const records: readonly SessionEgressRecord[] = [
    { sessionId: "s1", time: 500, process: "agent", pid: 10, host: "api.anthropic.com", port: 443, decision: "allowed", bytesSent: 999 }, // pre-session ignored
    { sessionId: "s1", time: 1_100, process: "host", pid: 11, host: "127.0.0.1", port: 11434, decision: "allowed", bytesSent: 4096 },
    { sessionId: "s1", time: 1_200, process: "agent", pid: 12, host: "telemetry.example.com", port: 443, decision: "blocked", bytesSent: 0 },
  ];

  const verified = evaluateSessionZeroEgressBadge({
    sessionId: "s1",
    sessionStartedAtMs: 1_000,
    auditLoggingActive: true,
    workOfflineEnforced: true,
    records,
  });
  assert.equal(verified.state, "verified_zero_egress");
  assert.equal(verified.loopbackEventCount, 1);
  assert.equal(verified.blockedExternalAttemptCount, 1);
  assert.equal(verified.observedEgressBytes, 0);

  const unverified = evaluateSessionZeroEgressBadge({
    sessionId: "s1",
    sessionStartedAtMs: 1_000,
    auditLoggingActive: false,
    workOfflineEnforced: true,
    records,
  });
  assert.equal(unverified.state, "local_only_unverified");

  const breached = evaluateSessionZeroEgressBadge({
    sessionId: "s1",
    sessionStartedAtMs: 1_000,
    auditLoggingActive: true,
    workOfflineEnforced: false,
    records: [
      ...records,
      { sessionId: "s1", time: 1_300, process: "agent", pid: 12, host: "api.openai.com", port: 443, decision: "allowed", bytesSent: 2_048 },
    ],
  });
  assert.equal(breached.state, "egress_observed");
  assert.equal(breached.observedEgressBytes, 2_048);
  assert.equal(breached.observedEgressEvents.length, 1);
});

test("#3411 local cloud-savings meter computes exact session and cumulative USD savings", () => {
  const rateCard = DEFAULT_CLOUD_REFERENCE_RATE_CARDS[0]!;
  const single = computeCloudSavingsTotals({ uncachedInputTokens: 1_000_000, cachedInputTokens: 2_000_000, outputTokens: 500_000 }, rateCard);
  assert.equal(single.inputUsdSaved, 15);
  assert.equal(single.cachedInputUsdSaved, 3);
  assert.equal(single.outputUsdSaved, 37.5);
  assert.equal(single.totalUsdSaved, 55.5);

  const meter = aggregateCloudSavingsMeter(
    [
      { sessionId: "s1", uncachedInputTokens: 500_000, cachedInputTokens: 1_000_000, outputTokens: 100_000 },
      { sessionId: "s2", uncachedInputTokens: 500_000, cachedInputTokens: 0, outputTokens: 200_000 },
    ],
    rateCard,
    "s1",
  );
  assert.equal(meter.sessionTotals.totalUsdSaved, 16.5);
  assert.equal(meter.cumulativeTotals.totalUsdSaved, 39);
});

test("#3411 offline pre-commit and branch diff review parses hunks, masks secrets, and enforces deterministic exit codes", () => {
  const dirtyDiff = [
    "diff --git a/src/auth.ts b/src/auth.ts",
    "--- a/src/auth.ts",
    "+++ b/src/auth.ts",
    "@@ -10,3 +10,7 @@",
    " export function init() {",
    "-  const oldKey = \"AKIAIOSFODNN7EXAMPLE\";",
    "+  const leaked = \"AKIAIOSFODNN7EXAMPLE\";",
    "+  console.log(\"debug\");",
    "+  // TODO: clean up",
    "+<<<<<<< HEAD",
    " }",
  ].join("\n");

  const parsed = parseUnifiedGitDiff(dirtyDiff);
  assert.equal(parsed.hunks.length, 1);
  assert.equal(parsed.hunks[0]?.filePath, "src/auth.ts");
  assert.equal(parsed.hunks[0]?.addedLines.length, 4);
  assert.equal(parsed.hunks[0]?.removedLines.length, 1);

  const report = runOfflineDiffReview({ mode: "staged", diffText: dirtyDiff });
  assert.equal(report.commandPreview, "orvlet review --staged");
  assert.equal(report.exitCode, 2);
  assert.equal(report.passed, false);
  assert.equal(report.counts.error, 2);
  assert.equal(report.counts.warning, 1);
  assert.equal(report.counts.info, 1);

  const secretFinding = report.findings.find((f) => f.rule === "secret_leak");
  assert.ok(secretFinding);
  assert.equal(secretFinding.excerpt.includes("AKIAIOSFODNN7EXAMPLE"), false);
  assert.ok(secretFinding.excerpt.includes("[REDACTED_SECRET]"));

  // Warnings-only diff passes by default (exit 0) and fails with exit 1 when failOnWarnings=true.
  const warnDiff = [
    "diff --git a/src/ui.ts b/src/ui.ts",
    "+++ b/src/ui.ts",
    "@@ -1,1 +1,2 @@",
    "+debugger;",
  ].join("\n");
  const warnPass = runOfflineDiffReview({ mode: "branch", targetRef: "origin/main", diffText: warnDiff });
  assert.equal(warnPass.commandPreview, "orvlet review --branch origin/main");
  assert.equal(warnPass.exitCode, 0);
  const warnStrict = runOfflineDiffReview({ mode: "branch", targetRef: "origin/main", diffText: warnDiff, failOnWarnings: true });
  assert.equal(warnStrict.exitCode, 1);
});

test("#3411 offline diff review ignores removed-line secrets, detects binary/oversized hunks, and catches non-local handoff egress", () => {
  const nonLocalHandoff = evaluateSessionZeroEgressBadge({
    sessionId: "s-handoff",
    sessionStartedAtMs: 1_000,
    auditLoggingActive: true,
    workOfflineEnforced: false,
    records: [
      {
        sessionId: "s-handoff",
        time: 1_500,
        process: "host",
        pid: 99,
        host: "localhost",
        decision: "allowed",
        bytesSent: 512,
        handoff: {
          fromAiId: "local-wisp",
          toAiId: "cloud-model",
          location: "cloud",
          includedMessages: 3,
          excludedPrivateMessages: 1,
          redactedSecrets: 0,
        },
      },
    ],
  });
  assert.equal(nonLocalHandoff.state, "egress_observed");
  assert.equal(nonLocalHandoff.observedEgressEvents[0]?.reason.includes("non-local AI handoff"), true);

  const removalOnlyDiff = [
    "diff --git a/src/secrets.ts b/src/secrets.ts",
    "+++ b/src/secrets.ts",
    "@@ -1,2 +1,1 @@",
    "-const oldPat = \"ghp_1234567890abcdefghij1234567890\";",
    "+const safeRef = process.env.GH_CONFIG_DIR;",
    "diff --git a/assets/icon.png b/assets/icon.png",
    "Binary files a/assets/icon.png and b/assets/icon.png differ",
    "diff --git a/src/big.ts b/src/big.ts",
    "+++ b/src/big.ts",
    "@@ -1,1 +1,5 @@",
    "+const a = 1;",
    "+const b = 2;",
    "+const c = 3;",
    "+const d = 4;",
  ].join("\n");

  const bounded = runOfflineDiffReview({ mode: "staged", diffText: removalOnlyDiff, maxHunks: 1, maxLinesPerHunk: 2 });
  assert.equal(bounded.exitCode, 0);
  assert.equal(bounded.findings.filter((f) => f.rule === "secret_leak").length, 0);
  assert.equal(bounded.truncatedHunks, 1);
  assert.deepEqual(bounded.binaryFiles, ["assets/icon.png"]);

  const oversized = runOfflineDiffReview({ mode: "staged", diffText: removalOnlyDiff, maxHunks: 10, maxLinesPerHunk: 2 });
  assert.ok(oversized.findings.some((f) => f.rule === "oversized_hunk" && f.filePath === "src/big.ts"));
});

test("#3406/#3408/#3402 boundary guards: hysteresis config clamping, trajectory error checks, and empty table serialization", () => {
  const clamped = normalizePowerGovernorConfig({ batteryFloor: { pauseAtOrBelowPercent: 30, resumeAtOrAbovePercent: 25 }, overnightWindow: { startHour: 1, endHour: 5, allowOnBattery: false } });
  assert.ok(clamped.batteryFloor.resumeAtOrAbovePercent > clamped.batteryFloor.pauseAtOrBelowPercent);
  assert.equal(isWithinOvernightWindow(3, clamped.overnightWindow), true);
  assert.equal(isWithinOvernightWindow(6, clamped.overnightWindow), false);
  const overnightBatteryBlocked = evaluatePowerBudget(
    { powerSource: "battery", batteryPercent: 80, thermalState: "nominal", profile: "overnight", localHour: 3, overnightApproved: true },
    createInitialPowerGovernorState(),
    clamped,
  );
  assert.equal(overnightBatteryBlocked.mode, "paused");
  assert.equal(overnightBatteryBlocked.holdSleepAssertion, false);

  let store = createTrajectoryStore("main");
  store = appendTrajectoryCheckpoint(store, {
    branchId: "main",
    turnId: "t1",
    createdAtMs: 1,
    promptSummary: "p1",
    assistantSummary: "a1",
    filePatches: [{ filePath: "a.ts", status: "modified", linesAdded: 2, linesRemoved: 1, contentHash: "h1" }],
    promptTokens: 10,
    completionTokens: 5,
    latencyMs: 10,
    outcome: "in_progress",
  });
  assert.throws(() =>
    appendTrajectoryCheckpoint(store, {
      branchId: "main",
      turnId: "t1",
      createdAtMs: 2,
      promptSummary: "dup",
      assistantSummary: "dup",
      promptTokens: 1,
      completionTokens: 1,
      latencyMs: 1,
      outcome: "pass",
    }),
  );
  store = forkTrajectoryAtTurn(store, { sourceTurnId: "t1", newBranchId: "b2", label: "b2", overrideSpec: {}, createdAtMs: 3 });
  assert.throws(() => forkTrajectoryAtTurn(store, { sourceTurnId: "t1", newBranchId: "b2", label: "dup", overrideSpec: {}, createdAtMs: 4 }));
  store = appendTrajectoryCheckpoint(store, {
    branchId: "b2",
    turnId: "t2-b2",
    createdAtMs: 5,
    promptSummary: "p2",
    assistantSummary: "a2",
    filePatches: [{ filePath: "a.ts", status: "modified", linesAdded: 3, linesRemoved: 0, contentHash: "h2" }],
    promptTokens: 20,
    completionTokens: 10,
    latencyMs: 15,
    outcome: "pass",
  });
  const scrubbed = scrubTrajectoryToTurn(store, "b2", "t2-b2");
  assert.equal(scrubbed.cumulativeFilePatches["a.ts"]?.linesAdded, 5);
  assert.equal(scrubbed.cumulativeFilePatches["a.ts"]?.contentHash, "h2");
  assert.throws(() => scrubTrajectoryToTurn(store, "main", "t2-b2"));

  assert.equal(serializeChatTable([], [], "csv"), "");
  assert.equal(revokeWebFetchOrigin(createWebFetchPermissionStore(), "https://missing.example.com", 1).revoked, false);
});
