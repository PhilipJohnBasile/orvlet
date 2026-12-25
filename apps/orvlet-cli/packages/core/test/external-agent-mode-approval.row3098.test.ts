// Row 3098: opt-in mode-aware answers, the agent's own allow_always option, typed denial feedback.
import assert from "node:assert/strict";
import test from "node:test";
import { AGENT_ALLOW_ALWAYS_REASON } from "@orvlet/contracts";
import { modeAnswerFor, requestExternalAgentPermission } from "../src/runtime/methods/external-agent-permission.ts";

function setup(mode: string, broker: (request: Record<string, unknown>) => Record<string, unknown>, permissionMode?: string) {
  const asked: Record<string, unknown>[] = [];
  const notices: string[] = [];
  const runtime = {
    sessionId: "s1",
    getMode: () => mode,
    permissionBroker: {
      requestPermission: async (request: Record<string, unknown>) => {
        asked.push(request);
        return broker(request);
      },
    },
  };
  const context = (follows: boolean) => ({
    turnId: "t1",
    traceContext: { traceId: "tr" },
    agentTitle: "Fake",
    ...(permissionMode ? { permissionMode } : {}),
    ...(follows ? { followsPermissionMode: async () => true } : {}),
  });
  const row = { id: "c1", toolName: "Edit", input: {} };
  const call = (follows: boolean, kind: string, request: Record<string, unknown> = {}) =>
    requestExternalAgentPermission(
      runtime as never,
      context(follows) as never,
      row as never,
      { toolCall: { id: "c1", title: "Edit a.txt", kind }, hasAllowOnce: true, ...request } as never,
      new AbortController().signal,
      async () => undefined,
      (message) => notices.push(message),
    );
  return { asked, notices, call };
}

test("mode table: reads never wait, edit mode answers edits, auto and full answer all, ask and plan ask", () => {
  assert.equal(modeAnswerFor("build", "read")?.answer, "allow_once");
  assert.equal(modeAnswerFor("build", "edit"), undefined);
  assert.equal(modeAnswerFor("plan", "execute"), undefined);
  assert.equal(modeAnswerFor("edit", "delete")?.answer, "allow_once");
  assert.equal(modeAnswerFor("edit", "execute"), undefined);
  for (const mode of ["auto", "yolo", "turbo"]) assert.equal(modeAnswerFor(mode, "execute")?.answer, "allow_once");
});

test("off by default: every request asks the user, whatever the mode", async () => {
  const { asked, call } = setup("yolo", () => ({ decision: "deny", reason: "Denied" }));
  assert.equal(await call(false, "read"), "reject");
  assert.equal(asked.length, 1);
});

test("on: the mode answers without asking and announces non-read approvals", async () => {
  const full = setup("yolo", () => ({ decision: "deny" }));
  assert.equal(await full.call(true, "execute"), "allow_once");
  assert.equal(full.asked.length, 0);
  assert.match(full.notices[0] ?? "", /approved "Edit a\.txt" automatically \(Full access\)/u);
  const read = setup("build", () => ({ decision: "deny" }));
  assert.equal(await read.call(true, "read"), "allow_once");
  assert.deepEqual(read.notices, []);
  const ask = setup("build", () => ({ decision: "allow" }));
  assert.equal(await ask.call(true, "edit"), "allow_once");
  assert.equal(ask.asked.length, 1);
  const noOnce = setup("yolo", () => ({ decision: "allow" }));
  assert.equal(await noOnce.call(true, "execute", { hasAllowOnce: false }), "cancelled");
  assert.equal(noOnce.asked.length, 1);
});

test("allow_always is offered only when the agent sent it and only the user's choice returns it", async () => {
  const withOption = setup("build", () => ({ decision: "allow", reason: AGENT_ALLOW_ALWAYS_REASON }));
  assert.equal(await withOption.call(true, "execute", { hasAllowAlways: true }), "allow_always");
  assert.equal(withOption.asked[0]?.optionsPolicy, "agent-allow-always");
  const without = setup("build", () => ({ decision: "allow", reason: AGENT_ALLOW_ALWAYS_REASON }));
  assert.equal(await without.call(true, "execute"), "allow_once");
  assert.equal(without.asked[0]?.optionsPolicy, "no-always-allow");
});

test("typed denial feedback reaches only an agent that accepts it", async () => {
  const reason = "The user doesn't want to proceed. To tell you how to proceed, the user said:\nuse a temp file";
  const accepted: string[] = [];
  const takes = setup("build", () => ({ decision: "deny", reason }));
  assert.equal(await takes.call(false, "edit", { denyFeedback: (text: string) => accepted.push(text) }), "reject");
  assert.deepEqual(accepted, ["use a temp file"]);
  assert.equal(takes.asked[0]?.optionsPolicy, "no-always-allow");
  const refuses = setup("build", () => ({ decision: "deny", reason }));
  assert.equal(await refuses.call(false, "edit"), "reject");
});

// Row 3115: the composer admits a mode per turn while the runtime default can remain unchanged.
test("admitted edit/full/plan modes govern real hook policy instead of stale runtime defaults", async () => {
  for (const permissionMode of ["edit", "yolo"]) {
    const run = setup("build", () => ({ decision: "deny" }), permissionMode);
    assert.equal(await run.call(true, "edit"), "allow_once");
    assert.equal(run.asked.length, 0);
  }
  const plan = setup("yolo", () => ({ decision: "deny" }), "plan");
  assert.equal(await plan.call(true, "execute"), "reject");
  assert.equal(plan.asked[0]?.mode, "plan");
});
