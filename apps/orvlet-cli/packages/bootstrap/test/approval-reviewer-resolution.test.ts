// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/*.test.ts
// The approval reviewer (specs/approval-reviewer.md) resolves only through the interaction
// registry, exactly like a user's "Allow once", with its own label; the user always wins a race;
// a client can never claim a reviewer approval; and nothing here reaches Full access.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PermissionBrokerRequest, SessionEvent } from "@orvlet/contracts";
import type { ApprovalReviewOutcome } from "@orvlet/core";
import {
  ApprovalReviewerSettingsReader,
  startApprovalReview,
} from "../src/orvlet-protocol/approval-reviewer.ts";
import { v4AnswerToPermissionResponse } from "../src/orvlet-protocol/interaction-broker.ts";
import { buildProtocolPermissionOptions } from "../src/permission-options.ts";
import {
  V4InteractionRegistry,
  type V4InteractionAnswer,
} from "../src/orvlet-protocol-v4/interaction-registry.ts";

const options = buildProtocolPermissionOptions({ toolName: "Bash", input: { command: "ls" } });
const APPROVAL = { risk: "low" as const, reason: "Lists the workspace." };
const reviewer = { reviewer: { onPause: () => {} } };

function register(
  registry: V4InteractionRegistry,
  id: string,
  extra: Record<string, unknown> = reviewer,
): { answers: V4InteractionAnswer[] } {
  const answers: V4InteractionAnswer[] = [];
  registry.register(id, (answer) => answers.push(answer), {
    sessionId: "sess_1",
    kind: "other",
    ...extra,
  });
  return { answers };
}

test("a reviewer approval resolves like Allow once with its own label", () => {
  const registry = new V4InteractionRegistry();
  const { answers } = register(registry, "perm_1");
  assert.equal(registry.resolveByReviewer("perm_1", "sess_1", APPROVAL), true);
  assert.deepEqual(answers, [{ optionId: "allowOnce", reviewerApproval: APPROVAL }]);
  const response = v4AnswerToPermissionResponse(answers[0]!, options, "Bash");
  assert.deepEqual(response, {
    decision: "allow",
    reason: "Approved by reviewer (low risk): Lists the workspace.",
    reviewerApproval: APPROVAL,
  });
  assert.equal("permissionUpdates" in response, false);
  assert.equal("sessionPermissionUpdates" in response, false);
  assert.equal("sessionBrowserSiteGrant" in response, false);
  assert.doesNotMatch(response.reason ?? "", /Full access|Approved once/);
  // Settled: a second verdict is a no-op.
  assert.equal(registry.resolveByReviewer("perm_1", "sess_1", APPROVAL), false);
});

test("the user's answer wins; a late reviewer verdict is a no-op", () => {
  const registry = new V4InteractionRegistry();
  const { answers } = register(registry, "perm_2");
  assert.equal(registry.resolve("perm_2", { optionId: "deny" }), true);
  assert.equal(registry.resolveByReviewer("perm_2", "sess_1", APPROVAL), false);
  assert.deepEqual(answers, [{ optionId: "deny" }]);
});

test("a client answer cannot claim a reviewer approval", () => {
  const registry = new V4InteractionRegistry();
  const { answers } = register(registry, "perm_3");
  assert.equal(
    registry.resolve("perm_3", { optionId: "allowOnce", reviewerApproval: APPROVAL }),
    true,
  );
  assert.deepEqual(answers, [{ optionId: "allowOnce" }]);
  assert.equal(v4AnswerToPermissionResponse(answers[0]!, options, "Bash").reason, "Approved once");
});

test("the reviewer cannot resolve another session, an unreviewed or paused request, or a non-low risk", () => {
  const registry = new V4InteractionRegistry();
  register(registry, "perm_4");
  assert.equal(registry.resolveByReviewer("perm_4", "sess_other", APPROVAL), false);
  assert.equal(
    registry.resolveByReviewer("perm_4", "sess_1", {
      risk: "medium",
      reason: "x",
    } as unknown as typeof APPROVAL),
    false,
  );
  register(registry, "perm_5", {});
  assert.equal(registry.resolveByReviewer("perm_5", "sess_1", APPROVAL), false);
  const answers: V4InteractionAnswer[] = [];
  registry.register("ask_1", (answer) => answers.push(answer), {
    sessionId: "sess_1",
    kind: "askUserQuestion",
    ...reviewer,
  });
  assert.equal(registry.resolveByReviewer("ask_1", "sess_1", APPROVAL), false);
});

test("the reviewer cannot resolve while a Full access grant is in progress", async () => {
  const registry = new V4InteractionRegistry();
  let release!: () => void;
  const answers: V4InteractionAnswer[] = [];
  registry.register("perm_6", (answer) => answers.push(answer), {
    sessionId: "sess_1",
    kind: "other",
    ...reviewer,
    fullAccess: () => new Promise<void>((resolve) => (release = resolve)),
  });
  const grant = registry.resolveFullAccess("perm_6", "sess_1");
  assert.equal(registry.resolveByReviewer("perm_6", "sess_1", APPROVAL), false);
  release();
  assert.equal(await grant, true);
  assert.deepEqual(answers, [{ optionId: "allowOnce", fullAccessGranted: true }]);
});

test("pausing from a pending request or a recent reviewer approval pauses the task", async () => {
  const registry = new V4InteractionRegistry();
  let paused = 0;
  register(registry, "perm_7", { reviewer: { onPause: () => (paused += 1) } });
  assert.equal(await registry.snoozeAutoResolution("perm_7"), true);
  assert.equal(paused, 1);
  assert.equal(registry.isReviewerPaused("sess_1"), true);
  assert.equal(registry.resolveByReviewer("perm_7", "sess_1", APPROVAL), false);

  const other = new V4InteractionRegistry();
  register(other, "perm_8");
  assert.equal(other.resolveByReviewer("perm_8", "sess_1", APPROVAL), true);
  assert.equal(other.isReviewerPaused("sess_1"), false);
  assert.equal(await other.snoozeAutoResolution("perm_8"), true);
  assert.equal(other.isReviewerPaused("sess_1"), true);
  assert.equal(await other.snoozeAutoResolution("unknown"), false);
});

async function settingsFile(content: string | undefined): Promise<ApprovalReviewerSettingsReader> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-reviewer-"));
  const path = join(dir, "approval-reviewer.json");
  if (content !== undefined) await writeFile(path, content);
  return new ApprovalReviewerSettingsReader(path);
}

test("settings file: missing is off, invalid is off with an error, valid is read", async () => {
  assert.deepEqual(await (await settingsFile(undefined)).read(), {
    key: "missing",
    settings: { version: 1, mode: "off" },
  });
  const invalid = await (await settingsFile('{"version":1,"mode":"always"}')).read();
  assert.equal(invalid.settings.mode, "off");
  assert.match(invalid.error ?? "", /invalid at mode/);
  const tooFast = await (
    await settingsFile('{"version":1,"mode":"suggest","timeoutMs":10}')
  ).read();
  assert.equal(tooFast.settings.mode, "off");
  const valid = await (
    await settingsFile('{"version":1,"mode":"auto_low_risk","timeoutMs":15000}')
  ).read();
  assert.deepEqual(valid.settings, { version: 1, mode: "auto_low_risk", timeoutMs: 15000 });
});

function permissionRequest(id: string): PermissionBrokerRequest {
  return {
    requestId: id,
    sessionId: "sess_1" as PermissionBrokerRequest["sessionId"],
    traceId: "trace_1" as PermissionBrokerRequest["traceId"],
    toolCallId: `call_${id}` as PermissionBrokerRequest["toolCallId"],
    toolName: "Bash",
    input: { command: "cat README.md" },
    mode: "build" as PermissionBrokerRequest["mode"],
    ruleId: "rule",
    reason: "Tool has side effects and requires approval",
    riskLevel: "high",
    requestedAt: new Date(),
  };
}

function fakeContext(
  registry: V4InteractionRegistry,
  review: (signal?: AbortSignal) => Promise<ApprovalReviewOutcome>,
) {
  const events: SessionEvent[] = [];
  const context = {
    v4Interactions: registry,
    sessions: new Map([
      [
        "sess_1",
        {
          traceContext: { traceId: "trace_1" },
          app: {
            runtime: {
              reviewApprovalRequest: (_request: unknown, options?: { signal?: AbortSignal }) =>
                review(options?.signal),
              appendEvent: async (event: SessionEvent) => {
                events.push(event);
              },
            },
          },
        },
      ],
    ]),
  };
  return { context: context as never, events };
}

/** Waits until the expected state arrived (bounded), instead of a fixed delay that can be too short. */
async function waitUntil(predicate: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A short pause for assertions that nothing happens (they cannot fail because of timing). */
const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

test("auto mode: an approve/low verdict resolves the request through the registry", async () => {
  const registry = new V4InteractionRegistry();
  const reader = await settingsFile('{"version":1,"mode":"auto_low_risk"}');
  const verdict = { decision: "approve" as const, risk: "low" as const, reason: "Reads a file." };
  const { context, events } = fakeContext(registry, async () => ({ kind: "approve", verdict }));
  const request = permissionRequest("perm_9");
  const handle = startApprovalReview(context, request, { settingsReader: reader });
  const answers: V4InteractionAnswer[] = [];
  registry.register("perm_9", (answer) => answers.push(answer), {
    sessionId: "sess_1",
    kind: "other",
    ...handle.registration,
  });
  await waitUntil(() => answers.length > 0 && events.length > 0, "the approval");
  assert.deepEqual(answers, [
    { optionId: "allowOnce", reviewerApproval: { risk: "low", reason: "Reads a file." } },
  ]);
  const states = events.map((event) => (event.payload as { state: unknown }).state);
  assert.deepEqual(states, [{ status: "reviewing", mode: "auto_low_risk" }]);
  handle.settle({ decision: "allow", reviewerApproval: { risk: "low", reason: "Reads a file." } });
});

test("suggest mode never resolves; it only publishes the recommendation", async () => {
  const registry = new V4InteractionRegistry();
  const reader = await settingsFile('{"version":1,"mode":"suggest"}');
  const verdict = { decision: "approve" as const, risk: "low" as const, reason: "Reads a file." };
  const { context, events } = fakeContext(registry, async () => ({ kind: "recommend", verdict }));
  const handle = startApprovalReview(context, permissionRequest("perm_10"), {
    settingsReader: reader,
  });
  const { answers } = register(registry, "perm_10", handle.registration);
  await waitUntil(() => events.length >= 2, "the recommendation");
  assert.deepEqual(answers, []);
  const states = events.map((event) => (event.payload as { state: unknown }).state);
  assert.deepEqual(states, [
    { status: "reviewing", mode: "suggest" },
    { status: "recommendation", mode: "suggest", verdict },
  ]);
  handle.settle(undefined);
});

test("a user who answers while the reviewer runs wins and nothing more is published", async () => {
  const registry = new V4InteractionRegistry();
  const reader = await settingsFile('{"version":1,"mode":"auto_low_risk"}');
  let aborted = false;
  const { context, events } = fakeContext(
    registry,
    (signal) =>
      new Promise<ApprovalReviewOutcome>((resolve) => {
        signal?.addEventListener("abort", () => {
          aborted = true;
          resolve({ kind: "aborted" });
        });
      }),
  );
  const handle = startApprovalReview(context, permissionRequest("perm_11"), {
    settingsReader: reader,
  });
  const { answers } = register(registry, "perm_11", handle.registration);
  await waitUntil(() => events.length >= 1, "the reviewing state");
  assert.equal(registry.resolve("perm_11", { optionId: "deny" }), true);
  handle.settle({ decision: "deny" });
  await waitUntil(() => aborted, "the review to be aborted");
  await pause();
  assert.equal(aborted, true);
  assert.deepEqual(answers, [{ optionId: "deny" }]);
  assert.equal(events.length, 1, "only the 'reviewing' state was published");
});

test("off, paused, and forwarded requests are not reviewed", async () => {
  const registry = new V4InteractionRegistry();
  let calls = 0;
  const { context, events } = fakeContext(registry, async () => {
    calls += 1;
    return { kind: "aborted" };
  });
  const off = await settingsFile('{"version":1,"mode":"off"}');
  startApprovalReview(context, permissionRequest("perm_12"), { settingsReader: off });
  const on = await settingsFile('{"version":1,"mode":"auto_low_risk"}');
  startApprovalReview(
    context,
    { ...permissionRequest("perm_13"), origin: { kind: "subagent" } as never },
    { settingsReader: on },
  );
  await pause();
  assert.equal(calls, 0);
  assert.equal(events.length, 0);
  register(registry, "perm_14");
  await registry.snoozeAutoResolution("perm_14");
  startApprovalReview(context, permissionRequest("perm_15"), { settingsReader: on });
  await waitUntil(() => events.length >= 1, "the paused state");
  await pause();
  assert.equal(calls, 0);
  assert.deepEqual(
    events.map((event) => (event.payload as { state: unknown }).state),
    [{ status: "paused" }],
  );
});

test("the settings file's review instructions reach the review request (specs/approval-reviewer.md)", async () => {
  const registry = new V4InteractionRegistry();
  const reader = await settingsFile('{"version":1,"mode":"suggest","instructions":"Treat migrations/ as high risk."}');
  const requests: Array<{ instructions?: string }> = [];
  const verdict = { decision: "escalate" as const, risk: "high" as const, reason: "Touches migrations." };
  const context = {
    v4Interactions: registry,
    sessions: new Map([
      [
        "sess_1",
        {
          traceContext: { traceId: "trace_1" },
          app: {
            runtime: {
              reviewApprovalRequest: async (request: { instructions?: string }) => {
                requests.push(request);
                return { kind: "recommend", verdict };
              },
              appendEvent: async () => undefined,
            },
          },
        },
      ],
    ]),
  };
  const handle = startApprovalReview(context as never, permissionRequest("perm_40"), { settingsReader: reader });
  register(registry, "perm_40", handle.registration);
  await waitUntil(() => requests.length >= 1, "the review request");
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.instructions, "Treat migrations/ as high risk.");
  handle.settle(undefined);
});
