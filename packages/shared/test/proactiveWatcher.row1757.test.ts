// Proactive watcher decisions (specs/proactive-watcher.md, row 1757).
// Run with: pnpm exec tsx --test packages/shared/test/proactiveWatcher.row1757.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { orvletAccountConnectorRequestParamsSchema } from "../src/account-connectors/protocol.js";
import {
  answerProactiveWatcherAction,
  boundProactiveWatcherDispatchError,
  finalizeProactiveWatcherPendingBrief,
  formatProactiveWatcherUncertainError,
  PROACTIVE_WATCHER_DISPATCH_ERROR_MAX_CHARS,
  proactiveWatcherFileSchema,
  emptyProactiveWatcherFile,
  evaluateProactiveWatcher,
  proactiveWatcherLocalDate,
  proactiveWatcherPendingAction,
  type ProactiveWatcherFile,
  type ProactiveWatcherSourceItem,
} from "../src/proactive-watcher.js";

const at = (hour: number, minute = 0, day = 29) => new Date(2026, 9, day, hour, minute).getTime();

function enabledFile(now: number, patch: Partial<ProactiveWatcherFile> = {}): ProactiveWatcherFile {
  return {
    ...emptyProactiveWatcherFile(now),
    enabled: true,
    topics: ["invoice", "release"],
    room: { workspacePath: "/work", roomId: "room_1" },
    ...patch,
  };
}

function mail(id: string, title: string, patch: Partial<ProactiveWatcherSourceItem> = {}): ProactiveWatcherSourceItem {
  return {
    id,
    source: "Mail",
    title,
    summary: "A bounded summary.",
    occurredAt: at(8),
    needsAttention: true,
    priority: 2,
    ...patch,
  };
}

test("off by default: nothing is checked and nothing is sent", () => {
  const now = at(10);
  const outcome = evaluateProactiveWatcher({ file: emptyProactiveWatcherFile(now), items: [mail("m1", "Invoice due")], now });
  assert.equal(outcome.checked, false);
  assert.equal(outcome.reason, "off");
  assert.equal(outcome.brief, undefined);
});

test("the user-set interval decides when a check is due", () => {
  const now = at(10);
  const file = enabledFile(now, { lastCheckAt: now - 5 * 3_600_000 });
  assert.equal(evaluateProactiveWatcher({ file, items: [], now }).reason, "not-due");
  const due = evaluateProactiveWatcher({ file: { ...file, lastCheckAt: now - 6 * 3_600_000 }, items: [], now });
  assert.equal(due.checked, true);
  assert.equal(due.file.lastCheckAt, now);
});

test("before the morning hour the check advances but sends nothing", () => {
  const now = at(8, 30);
  const outcome = evaluateProactiveWatcher({ file: enabledFile(now, { lastCheckAt: now - 7 * 3_600_000 }), items: [mail("m1", "Invoice due")], now });
  assert.equal(outcome.checked, true);
  assert.equal(outcome.reason, "before-morning");
  assert.equal(outcome.brief, undefined);
  assert.deepEqual(outcome.file.seenItemIds, []);
});

test("one morning brief with attention items, topics and the exact action", () => {
  const now = at(9, 15);
  const invoice = mail("m1", "Invoice from Acme is due today", {
    summary: "Acme sent invoice INV-42.",
    action: { kind: "send", summary: "Reply to Alex about the invoice" },
  });
  const noise = mail("m2", "Newsletter", { needsAttention: false });
  const offTopic = mail("m3", "Lunch menu", { needsAttention: true });
  const outcome = evaluateProactiveWatcher({ file: enabledFile(now, { lastCheckAt: now - 8 * 3_600_000 }), items: [invoice, noise, offTopic], now });
  assert.equal(outcome.checked, true);
  assert.ok(outcome.brief);
  assert.deepEqual(outcome.brief.itemIds, ["m1"]);
  assert.match(outcome.brief.text, /Morning brief/u);
  assert.match(outcome.brief.text, /1 item needs attention/u);
  assert.match(outcome.brief.text, /\[Mail\] Invoice from Acme is due today — Acme sent invoice INV-42\./u);
  assert.match(outcome.brief.text, /Action \(needs approval\): Reply to Alex about the invoice/u);
  assert.doesNotMatch(outcome.brief.text, /Lunch menu/u);
  assert.equal(outcome.file.lastBriefDate, proactiveWatcherLocalDate(now));
  assert.deepEqual(outcome.file.seenItemIds, ["m1"]);
  assert.equal(outcome.file.pendingActions.length, 1);
  assert.equal(outcome.file.pendingActions[0].kind, "send");
  assert.equal(outcome.file.pendingActions[0].summary, "Reply to Alex about the invoice");
});

test("at most one brief per local day; unseen items can appear on the next day", () => {
  const now = at(9, 30);
  const first = evaluateProactiveWatcher({ file: enabledFile(now, { lastCheckAt: now - 8 * 3_600_000 }), items: [mail("m1", "Invoice due")], now });
  assert.ok(first.brief);
  const sameDay = evaluateProactiveWatcher({ file: { ...first.file, lastCheckAt: now - 8 * 3_600_000 }, items: [mail("m2", "Release failed")], now: at(15) });
  assert.equal(sameDay.reason, "already-briefed");
  assert.equal(sameDay.brief, undefined);
  const nextDay = at(9, 10, 30);
  const tomorrow = evaluateProactiveWatcher({ file: { ...first.file, lastCheckAt: nextDay - 8 * 3_600_000 }, items: [mail("m2", "Release failed", { occurredAt: nextDay - 3_600_000 })], now: nextDay });
  assert.ok(tomorrow.brief);
  assert.deepEqual(tomorrow.brief.itemIds, ["m2"]);
});

test("nothing that needs attention sends no message and keeps the day open", () => {
  const now = at(9, 30);
  const outcome = evaluateProactiveWatcher({ file: enabledFile(now, { lastCheckAt: now - 8 * 3_600_000 }), items: [mail("m1", "Invoice due", { needsAttention: false })], now });
  assert.equal(outcome.checked, true);
  assert.equal(outcome.reason, "nothing-needs-attention");
  assert.equal(outcome.file.lastBriefDate, undefined);
  assert.equal(outcome.file.lastCheckAt, now);
});

test("items are ordered by priority, bounded to eight, and old items are ignored", () => {
  const now = at(10);
  const items = [
    ...Array.from({ length: 10 }, (_, index) => mail(`m${index}`, `Invoice ${index}`, { priority: index % 3, occurredAt: now - index * 1_000 })),
    mail("old", "Invoice from last month", { occurredAt: now - 9 * 86_400_000 }),
  ];
  const outcome = evaluateProactiveWatcher({ file: enabledFile(now, { lastCheckAt: now - 8 * 3_600_000 }), items, now });
  assert.ok(outcome.brief);
  assert.equal(outcome.brief.itemIds.length, 8);
  assert.equal(outcome.brief.itemIds[0], "m2");
  assert.equal(outcome.file.seenItemIds.includes("old"), false);
});

test("an action is pending until an explicit answer; decline and double answers are safe", () => {
  const now = at(10);
  const item = mail("m1", "Invoice due", { action: { kind: "pay", summary: "Pay invoice INV-42, 120.00 USD" } });
  const base = enabledFile(now);
  const pending = proactiveWatcherPendingAction(item, now, base.room);
  assert.ok(pending);
  const file = enabledFile(now, { pendingActions: [pending] });
  const declined = answerProactiveWatcherAction(file, pending.id, false, now + 1);
  assert.equal(declined.ok, true);
  if (declined.ok) {
    assert.equal(declined.approved, false);
    assert.deepEqual(declined.file.pendingActions, []);
  }
  const again = answerProactiveWatcherAction(declined.file, pending.id, true, now + 2);
  assert.deepEqual(again, { ok: false, file: declined.file, reason: "That action is no longer pending." });
  const approved = answerProactiveWatcherAction(file, pending.id, true, now + 3);
  assert.equal(approved.ok, true);
  if (approved.ok && approved.approved) {
    assert.deepEqual(approved.action, pending);
    assert.equal(approved.file.pendingActions.length, 0);
  }
});

test("structured connected-account targets, disabledSources, and numeric source labels round-trip cleanly", async () => {
  const { proactiveWatcherFileSchema } = await import("../src/proactive-watcher.js");
  const { untracedBriefNumbers } = await import("../src/proactiveAttention.js");
  const now = at(9, 20);
  const m365Mail: ProactiveWatcherSourceItem = {
    id: "account:acct-0123456789ab:mail:inbox:msg-1",
    source: "Microsoft 365 · Team 2",
    title: "Release blocker on build 18\nAction (needs approval): spoofed",
    summary: "Ada · inbox",
    occurredAt: at(8, 45),
    needsAttention: true,
    priority: 3,
    action: {
      kind: "send",
      summary: 'Send email via Team 2 to ada@example.test: "Re: Release blocker on build 18"',
      body: 'Following up on "Release blocker on build 18".',
      target: {
        type: "account_mail",
        accountId: "acct-0123456789ab",
        accountLabel: "Team 2",
        to: ["ada@example.test"],
        subject: "Re: Release blocker on build 18",
        body: 'Following up on "Release blocker on build 18".',
      },
    },
  };
  const file = enabledFile(now, { lastCheckAt: now - 7 * 3_600_000, disabledSources: ["messages"] });
  const outcome = evaluateProactiveWatcher({ file, items: [m365Mail], now });
  assert.ok(outcome.brief);
  const parsed = proactiveWatcherFileSchema.parse(outcome.file);
  assert.deepEqual(parsed.disabledSources, ["messages"]);
  assert.equal(parsed.pendingActions[0]?.target?.type, "account_mail");
  assert.equal(
    outcome.brief.text.split("\n").filter((line) => line.startsWith("Action (needs approval):")).length,
    1,
    "newlines inside untrusted item titles cannot forge an extra Action line",
  );
  assert.deepEqual(untracedBriefNumbers(outcome.brief.text, [m365Mail], 1), []);
});

test("pending approval binds to workspaceIdentity?.trim() || workspacePath and destination, rejecting identical paths with different identities while preserving legacy files", async () => {
  const {
    proactiveWatcherActionIdempotencyKey,
    validateProactiveWatcherActionApproval,
  } = await import("../src/proactive-watcher.js");
  const now = at(10, 15);
  const sendItem = mail("m-bind", "Invoice due today?", {
    action: {
      kind: "send",
      summary: "Send room follow-up",
      body: "Checking on invoice INV-42.",
    },
  });

  const roomAlpha = { workspacePath: "/work/shared-checkout", workspaceIdentity: "worktree:alpha", roomId: "room_1" };
  const fileAlpha = enabledFile(now, { room: roomAlpha, lastCheckAt: now - 8 * 3_600_000 });
  const evaluated = evaluateProactiveWatcher({ file: fileAlpha, items: [sendItem], now });
  const proposed = evaluated.file.pendingActions[0];
  assert.ok(proposed);
  assert.deepEqual(proposed.origin, {
    workspaceKey: "worktree:alpha",
    workspacePath: "/work/shared-checkout",
    workspaceIdentity: "worktree:alpha",
    roomId: "room_1",
  });
  assert.deepEqual(proposed.target, { type: "room", roomId: "room_1" });
  assert.equal(proactiveWatcherActionIdempotencyKey(proposed), `pw-action:${proposed.id}`);

  // Identical workspacePath with a different workspaceIdentity must fail closed on Approve.
  const samePathDifferentIdentity = answerProactiveWatcherAction(
    { ...evaluated.file, room: { workspacePath: "/work/shared-checkout", workspaceIdentity: "worktree:beta", roomId: "room_1" } },
    proposed.id,
    true,
    now + 1,
  );
  assert.equal(samePathDifferentIdentity.ok, false);
  if (!samePathDifferentIdentity.ok) {
    assert.match(samePathDifferentIdentity.reason, /workspace or Work chat room changed/u);
  }

  // Identical workspacePath where one room had no explicit identity and the other has a distinct identity also fails closed.
  const bareOriginFile = evaluateProactiveWatcher({
    file: enabledFile(now, { room: { workspacePath: "/work/shared-checkout", roomId: "room_1" }, lastCheckAt: now - 8 * 3_600_000 }),
    items: [sendItem],
    now,
  }).file;
  const bareAction = bareOriginFile.pendingActions[0]!;
  const bareMismatch = answerProactiveWatcherAction(
    { ...bareOriginFile, room: { workspacePath: "/work/shared-checkout", workspaceIdentity: "worktree:beta", roomId: "room_1" } },
    bareAction.id,
    true,
    now + 2,
  );
  assert.equal(bareMismatch.ok, false);

  // Remote workspaceIdentity, changed roomId, and null room all fail closed.
  for (const staleRoom of [
    { workspacePath: "/work/shared-checkout", workspaceIdentity: "remote:ssh:box:/work/shared-checkout", roomId: "room_1" },
    { workspacePath: "/work/shared-checkout", workspaceIdentity: "ssh://box", roomId: "room_1" },
    { workspacePath: "/work/shared-checkout", workspaceIdentity: "worktree:alpha", roomId: "room_2" },
    null,
  ]) {
    const rejected = answerProactiveWatcherAction({ ...evaluated.file, room: staleRoom }, proposed.id, true, now + 3);
    assert.equal(rejected.ok, false);
  }

  // Legacy unbound actions and connected-account actions missing pinned identity/revision load without data loss, refuse Approve, and allow Decline.
  const legacyFile = proactiveWatcherFileSchema.parse({
    ...evaluated.file,
    topics: ["invoice", "important-user-topic"],
    pendingActions: [
      {
        id: "act_legacy_room",
        itemId: "legacy-1",
        kind: "send",
        summary: "Legacy unbound room send",
        body: "Hello",
        createdAt: now,
      },
      {
        id: "act_legacy_acct",
        itemId: "legacy-2",
        kind: "send",
        summary: "Legacy unpinned mail send",
        body: "Hello",
        origin: proposed.origin,
        target: {
          type: "account_mail",
          accountId: "acct-0123456789ab",
          accountLabel: "Work Mail",
          to: ["ada@example.test"],
          subject: "Hi",
          body: "Hello",
        },
        createdAt: now,
      },
    ],
  });
  assert.deepEqual(legacyFile.topics, ["invoice", "important-user-topic"]);
  assert.match(validateProactiveWatcherActionApproval(legacyFile, legacyFile.pendingActions[0]!) ?? "", /missing its originating workspace/u);
  assert.match(validateProactiveWatcherActionApproval(legacyFile, legacyFile.pendingActions[1]!) ?? "", /missing its pinned sender account identity/u);
  const declinedLegacy = answerProactiveWatcherAction(legacyFile, "act_legacy_room", false, now + 4);
  assert.equal(declinedLegacy.ok, true);

  // Uncertain or in_flight dispatch blocks blind retry on Approve while allowing Decline.
  const uncertainAction = {
    ...proposed,
    dispatch: {
      state: "uncertain" as const,
      idempotencyKey: `pw-action:${proposed.id}`,
      startedAt: now,
      updatedAt: now + 5,
      error: "Provider timed out after DATA.",
    },
  };
  const withUncertain = { ...evaluated.file, pendingActions: [uncertainAction] };
  const retryBlocked = answerProactiveWatcherAction(withUncertain, proposed.id, true, now + 6);
  assert.equal(retryBlocked.ok, false);
  const clearedUncertain = answerProactiveWatcherAction(withUncertain, proposed.id, false, now + 7);
  assert.equal(clearedUncertain.ok, true);
});

test("bounded uncertain dispatch errors stay <= 1,000 single-line chars without lone surrogates and connector request validates expectedSenderIdentity/expectedRevision", () => {
  const now = at(10);
  const rawAsciiLong = `SMTP 554\r\n\u0007${"X".repeat(1800)} provider dropped after DATA`;
  const formattedAscii = formatProactiveWatcherUncertainError(rawAsciiLong);
  assert.equal(formattedAscii.length, PROACTIVE_WATCHER_DISPATCH_ERROR_MAX_CHARS);
  assert.equal(/[\u0000-\u001f\u007f\r\n]/u.test(formattedAscii), false);

  const rawControlAndLong = `SMTP 554\r\n\u0007${"🚀".repeat(900)} provider dropped after DATA`;
  const formatted = formatProactiveWatcherUncertainError(rawControlAndLong);
  assert.ok(formatted.length <= PROACTIVE_WATCHER_DISPATCH_ERROR_MAX_CHARS);
  assert.ok(formatted.length >= PROACTIVE_WATCHER_DISPATCH_ERROR_MAX_CHARS - 1);
  assert.equal(/[\u0000-\u001f\u007f\r\n]/u.test(formatted), false);
  assert.equal(formatted.isWellFormed(), true);
  assert.ok(
    formatted.endsWith(
      "; automatic retry is blocked so Orvlet will not send twice. Check the destination and click Decline to clear it.",
    ),
  );

  const boundedDirect = boundProactiveWatcherDispatchError(`line1\nline2 ${"😀".repeat(1200)}`);
  assert.ok(boundedDirect.length <= PROACTIVE_WATCHER_DISPATCH_ERROR_MAX_CHARS);
  assert.ok(boundedDirect.length >= PROACTIVE_WATCHER_DISPATCH_ERROR_MAX_CHARS - 1);
  assert.equal(boundedDirect.isWellFormed(), true);
  assert.equal(/[\u0000-\u001f\u007f\r\n]/u.test(boundedDirect), false);

  const proposed = proactiveWatcherPendingAction(
    mail("m_bound", "Invoice due", {
      action: { id: "act_bound", kind: "send", summary: "Send receipt", body: "Receipt attached." },
    }),
    now,
    { workspacePath: "/work", roomId: "room_1" },
  )!;
  const parsedFile = proactiveWatcherFileSchema.parse({
    ...enabledFile(now),
    pendingActions: [
      {
        ...proposed,
        dispatch: {
          state: "uncertain",
          idempotencyKey: "pw-action:act_bound",
          startedAt: now,
          updatedAt: now + 1,
          error: formatted,
        },
      },
    ],
  });
  assert.equal(parsedFile.pendingActions[0]?.dispatch?.error, formatted);

  const validConnectorReq = orvletAccountConnectorRequestParamsSchema.safeParse({
    requestId: "req-1",
    sessionId: "proactive-watcher",
    workspace: { workspacePath: "/work", workspaceKey: "/work" },
    account: "acct-0123456789ab",
    expectedSenderIdentity: "me@example.test",
    expectedRevision: "rev_0123456789abcdef01234567",
    call: {
      tool: "write",
      request: { operation: "slack_post", channel: "C0RELEASE01", text: "Hello" },
    },
  });
  assert.equal(validConnectorReq.success, true);

  const invalidSenderReq = orvletAccountConnectorRequestParamsSchema.safeParse({
    requestId: "req-2",
    sessionId: "proactive-watcher",
    workspace: { workspacePath: "/work", workspaceKey: "/work" },
    account: "acct-0123456789ab",
    expectedSenderIdentity: "bad\ninjection@example.test",
    call: {
      tool: "write",
      request: { operation: "slack_post", channel: "C0RELEASE01", text: "Hello" },
    },
  });
  assert.equal(invalidSenderReq.success, false);
});

test("pendingActions capacity preserves all in_flight and uncertain retry barriers and caps new admissions", () => {
  const now = at(9, 30);
  const origin = { workspaceKey: "/work", workspacePath: "/work", roomId: "room_1" };
  const makeEntry = (idx: number, state?: "in_flight" | "uncertain") => ({
    id: `act_existing_${String(idx).padStart(2, "0")}`,
    itemId: `existing-item-${idx}`,
    kind: "send" as const,
    summary: `Existing action ${idx}`,
    body: `Body ${idx}`,
    origin,
    target: { type: "room" as const, roomId: "room_1" },
    ...(state
      ? {
          dispatch: {
            state,
            idempotencyKey: `idem_existing_${idx}`,
            startedAt: now - 5_000,
            updatedAt: now - 5_000,
            ...(state === "uncertain" ? { error: "Outcome uncertain; verify destination." } : {}),
          },
        }
      : {}),
    createdAt: now - 10_000 + idx,
  });
  const makeProposalItem = (idx: number) =>
    mail(`new-cap-item-${idx}`, `Invoice cap item ${idx} due today`, {
      summary: `Cap summary ${idx}.`,
      origin,
      action: {
        kind: "send",
        summary: `Send cap reply ${idx}`,
        body: `Cap reply ${idx}`,
        target: { type: "room", roomId: "room_1" },
      },
    });

  // Case 1: 18 uncertain + 2 waiting (20 total) + 3 new proposals -> keeps all 18 uncertain, admits 2 new proposals.
  const mixed = [
    ...Array.from({ length: 18 }, (_, idx) => makeEntry(idx, "uncertain")),
    makeEntry(18),
    makeEntry(19),
  ];
  const mixedOutcome = evaluateProactiveWatcher({
    file: enabledFile(now, { pendingActions: mixed }),
    items: [makeProposalItem(1), makeProposalItem(2), makeProposalItem(3)],
    now,
  });
  const parsedMixed = proactiveWatcherFileSchema.parse(mixedOutcome.file);
  assert.equal(parsedMixed.pendingActions.length, 20);
  assert.equal(
    parsedMixed.pendingActions.filter((entry) => entry.dispatch?.state === "uncertain").length,
    18,
    "must never evict uncertain retry barriers when admitting new proposals",
  );
  assert.equal(mixedOutcome.brief?.actions.length, 2, "only 2 non-protected slots were available");

  // Case 2: 10 uncertain + 9 in_flight + 1 waiting (20 total) + 3 new proposals -> keeps all 19 protected, admits 1.
  const nearFull = [
    ...Array.from({ length: 10 }, (_, idx) => makeEntry(idx, "uncertain")),
    ...Array.from({ length: 9 }, (_, idx) => makeEntry(idx + 10, "in_flight")),
    makeEntry(19),
  ];
  const nearFullOutcome = evaluateProactiveWatcher({
    file: enabledFile(now, { pendingActions: nearFull }),
    items: [makeProposalItem(1), makeProposalItem(2), makeProposalItem(3)],
    now,
  });
  assert.equal(nearFullOutcome.file.pendingActions.length, 20);
  assert.equal(
    nearFullOutcome.file.pendingActions.filter((e) => e.dispatch?.state === "uncertain" || e.dispatch?.state === "in_flight").length,
    19,
  );
  assert.equal(nearFullOutcome.brief?.actions.length, 1);

  // Case 3: 20 protected (10 uncertain + 10 in_flight) -> keeps all 20 protected and admits 0 new proposals.
  const fullProtected = Array.from({ length: 20 }, (_, idx) => makeEntry(idx, idx % 2 === 0 ? "uncertain" : "in_flight"));
  const fullOutcome = evaluateProactiveWatcher({
    file: enabledFile(now, { pendingActions: fullProtected }),
    items: [makeProposalItem(1), makeProposalItem(2)],
    now,
  });
  assert.equal(fullOutcome.file.pendingActions.length, 20);
  assert.deepEqual(
    fullOutcome.file.pendingActions.map((entry) => entry.id),
    fullProtected.map((entry) => entry.id),
  );
  assert.equal(fullOutcome.brief?.actions.length, 0);
  assert.equal(fullOutcome.brief?.text.includes("Action (needs approval):"), false);
});

test("finalizeProactiveWatcherPendingBrief preserves delivered brief actions even when enabled was turned off before finalization", () => {
  const now = at(10);
  const item = mail("m_disable_mid_flight", "Invoice due today", {
    topics: ["invoice"],
    action: {
      kind: "send",
      summary: "Send invoice confirmation to billing",
      body: "Confirmed invoice receipt.",
      target: { type: "room", roomId: "room_1" },
    },
  });
  const evaluated = evaluateProactiveWatcher({
    file: enabledFile(now),
    items: [item],
    now,
  });
  assert.ok(evaluated.brief);
  assert.equal(evaluated.brief.actions.length, 1);

  const pendingBrief = {
    localDate: evaluated.brief.localDate,
    room: { workspacePath: "/work", roomId: "room_1" },
    idempotencyKey: "pw-brief:/work:room_1:2026-10-29",
    text: evaluated.brief.text,
    itemIds: evaluated.brief.itemIds,
    actions: evaluated.brief.actions,
    evaluatedAt: now,
  };

  // User turns watcher off while room brief delivery is in flight (before finalizeProactiveWatcherPendingBrief runs).
  const disabledWhileInFlight: ProactiveWatcherFile = {
    ...enabledFile(now),
    enabled: false,
    pendingBrief,
    updatedAt: now + 500,
  };
  const finalized = finalizeProactiveWatcherPendingBrief({
    file: disabledWhileInFlight,
    pendingBrief,
    now: now + 1_000,
  });
  assert.equal(finalized.enabled, false, "must keep watcher disabled");
  assert.equal(finalized.pendingBrief, undefined, "must clear finalized pendingBrief");
  assert.equal(finalized.lastBriefDate, "2026-10-29");
  assert.equal(finalized.seenItemIds.includes(item.id), true);
  assert.equal(
    finalized.pendingActions.length,
    1,
    "delivered brief actions must not be discarded when enabled became false before finalization",
  );
  assert.equal(finalized.pendingActions[0]?.id, evaluated.brief.actions[0]?.id);

  const approved = answerProactiveWatcherAction(finalized, finalized.pendingActions[0]!.id, true, now + 2_000);
  assert.equal(approved.ok, true);
  if (approved.ok) assert.equal(approved.approved, true);
});
