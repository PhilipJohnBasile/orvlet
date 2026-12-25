import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PermissionBrokerRequest, SessionEvent } from "@orvlet/contracts";
import type { ApprovalReviewOutcome } from "@orvlet/core";
import { V4InteractionRegistry, type V4InteractionAnswer } from "../src/orvlet-protocol-v4/interaction-registry.ts";
import { ApprovalReviewerSettingsReader, startApprovalReview } from "../src/orvlet-protocol/approval-reviewer.ts";
import { v4AnswerToPermissionResponse } from "../src/orvlet-protocol/interaction-permission.ts";

const denial = { risk: "high" as const, reason: "Keep the original; write a separate draft." };
const outcome: ApprovalReviewOutcome = { kind: "deny", verdict: { decision: "deny", ...denial } };
const approval = { risk: "low" as const, reason: "Writes the requested draft." };

function register(registry: V4InteractionRegistry, id: string, sessionId = "one", onPause = () => {}) {
  const answers: V4InteractionAnswer[] = [];
  const reviewer = { onPause };
  registry.register(id, (answer) => answers.push(answer), { sessionId, kind: "other", reviewer });
  return { answers, reviewer };
}

test("a refusal has reviewer provenance and no user retry or permission grant", () => {
  const registry = new V4InteractionRegistry();
  const { answers, reviewer } = register(registry, "request");
  assert.equal(registry.denyByReviewer("request", "one", denial, reviewer), true);
  const response = v4AnswerToPermissionResponse(answers[0]!, [], "Write");
  assert.equal(response.decision, "deny");
  assert.deepEqual(response.reviewerDenial, denial);
  assert.match(response.reason!, /Denied by auto-review/);
  for (const field of ["deniedByUser", "reasonSource", "permissionUpdates", "sessionPermissionUpdates", "sessionBrowserSiteGrant", "fullAccessGranted"]) assert.equal(field in response, false);
  assert.equal(registry.denyByReviewer("request", "one", denial, reviewer), false);
  const forged = register(registry, "forged");
  registry.resolve("forged", { optionId: "deny", reviewerDenial: denial });
  assert.deepEqual(forged.answers, [{ optionId: "deny" }]);
});

test("three refusals pause all outstanding reviews in only the owning task", () => {
  const registry = new V4InteractionRegistry();
  let paused = 0;
  register(registry, "pending-a", "one", () => paused++);
  register(registry, "pending-b", "one", () => paused++);
  const other = register(registry, "other", "two", () => { throw new Error("wrong task paused"); });
  for (let n = 1; n <= 3; n++) {
    const denied = register(registry, `deny-${n}`);
    assert.equal(registry.denyByReviewer(`deny-${n}`, "one", denial), true);
    assert.equal(Boolean(denied.answers[0]!.reviewerDenial!.paused), n === 3);
    if (n < 3) {
      register(registry, `allow-${n}`);
      assert.equal(registry.resolveByReviewer(`allow-${n}`, "one", approval), true, "approvals do not reset the refusal budget");
    }
  }
  assert.equal(paused, 2);
  assert.deepEqual(registry.reviewerPauseState("one"), { status: "paused", cause: "denial_limit" });
  assert.equal(registry.resolveByReviewer("pending-a", "one", approval), false);
  assert.equal(registry.denyByReviewer("pending-b", "one", denial), false);
  assert.equal(registry.resolveByReviewer("other", "two", approval, other.reviewer), true);
  assert.equal(registry.resolve("pending-a", { optionId: "deny" }), true, "the user can still decide");
});

test("replaced registrations, wrong sessions and user answers reject late review results", () => {
  const registry = new V4InteractionRegistry();
  const old = register(registry, "same-id");
  const current = register(registry, "same-id");
  assert.equal(registry.resolveByReviewer("same-id", "one", approval, old.reviewer), false);
  assert.equal(registry.denyByReviewer("same-id", "one", denial, old.reviewer), false);
  assert.equal(registry.denyByReviewer("same-id", "other", denial, current.reviewer), false);
  assert.equal(registry.resolve("same-id", { optionId: "allowOnce" }), true);
  assert.equal(registry.denyByReviewer("same-id", "one", denial, current.reviewer), false);
  assert.deepEqual(current.answers, [{ optionId: "allowOnce" }]);
  assert.deepEqual(old.answers, []);
});

test("refusals cannot interrupt a Full access grant or resolve a user question", async () => {
  const registry = new V4InteractionRegistry();
  let release!: () => void;
  const answers: V4InteractionAnswer[] = [];
  registry.register("full", (answer) => answers.push(answer), { sessionId: "one", kind: "other", reviewer: { onPause() {} }, fullAccess: () => new Promise<void>((resolve) => { release = resolve; }) });
  const granting = registry.resolveFullAccess("full", "one");
  assert.equal(registry.denyByReviewer("full", "one", denial), false);
  release();
  await granting;
  assert.deepEqual(answers, [{ optionId: "allowOnce", fullAccessGranted: true }]);
  const unregister = registry.register("question", () => { throw new Error("reviewer answered a user question"); }, { sessionId: "one", kind: "askUserQuestion", reviewer: { onPause() {} } });
  assert.equal(registry.denyByReviewer("question", "one", denial), false);
  unregister();
});

async function waitFor(predicate: () => boolean) {
  const until = Date.now() + 3_000;
  while (!predicate()) {
    assert.ok(Date.now() < until, "review did not finish");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function harness(t: test.TestContext, mode = "auto_review") {
  const home = await mkdtemp(join(tmpdir(), "orvlet-auto-review-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, "approval-reviewer.json");
  await writeFile(path, JSON.stringify({ version: 1, mode }));
  const registry = new V4InteractionRegistry();
  const events: SessionEvent[] = [];
  let resolveReview!: (result: ApprovalReviewOutcome) => void;
  let reviewing = false;
  const context = { v4Interactions: registry, sessions: new Map([["one", { traceContext: { traceId: "trace" }, app: { runtime: {
    reviewApprovalRequest: () => { reviewing = true; return new Promise<ApprovalReviewOutcome>((resolve) => { resolveReview = resolve; }); },
    appendEvent: async (event: SessionEvent) => { events.push(event); },
  } } }]]) };
  const request = { requestId: "request", sessionId: "one", traceId: "trace", toolCallId: "call", toolName: "Write", input: { file_path: "/workspace/report.md", content: "draft" }, riskLevel: "medium", requestedAt: new Date() } as PermissionBrokerRequest;
  const handle = startApprovalReview(context as never, request, { settingsReader: new ApprovalReviewerSettingsReader(path) });
  const answers: V4InteractionAnswer[] = [];
  registry.register("request", (answer) => answers.push(answer), { sessionId: "one", kind: "other", ...handle.registration });
  t.after(() => handle.settle(undefined));
  await waitFor(() => reviewing);
  return { path, registry, events, answers, handle, resolveReview: (result = outcome) => resolveReview(result) };
}

test("Auto-review reaches the registered denial path", async (t) => {
  const h = await harness(t);
  h.resolveReview();
  await waitFor(() => h.answers.length === 1);
  assert.deepEqual(h.answers, [{ optionId: "deny", reviewerDenial: denial }]);
});

test("changing settings while a review is pending leaves the prompt with the user", async (t) => {
  const h = await harness(t);
  await writeFile(h.path, JSON.stringify({ version: 1, mode: "off" }));
  h.resolveReview({ kind: "approve", verdict: { decision: "approve", ...approval } });
  await waitFor(() => h.events.length >= 2);
  assert.deepEqual(h.answers, []);
  assert.equal((h.events.at(-1)!.payload as { state: { cause: string } }).state.cause, "settings_changed");
});

test("cancelled and legacy-mode reviews cannot issue an automatic refusal", async (t) => {
  const cancelled = await harness(t);
  cancelled.handle.settle(undefined);
  cancelled.resolveReview();
  const suggest = await harness(t, "suggest");
  suggest.resolveReview();
  await waitFor(() => suggest.events.length >= 2);
  assert.deepEqual(cancelled.answers, []);
  assert.deepEqual(suggest.answers, []);
});
