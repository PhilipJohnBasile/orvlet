// Row 1378 pure selection and recipient-policy rules; this does not establish Host integration.
import assert from "node:assert/strict";
import test from "node:test";
import {
  decideCrossSessionMessage,
  resolveCrossSessionInboundPolicy,
  selectCrossSessionTask,
} from "../src/session/crossSessionMessagePolicy.js";

const local = { workspacePath: "/workspace/orvlet" };
const remote = { workspacePath: "/workspace/orvlet", workspaceIdentity: "remote:ssh:builder:/workspace/orvlet" };

test("independent same-workspace tasks can be selected without parent-child ownership", () => {
  const result = selectCrossSessionTask({
    caller: { ...local, taskId: "current" },
    requestedTaskId: "sibling",
    candidates: [{ ...local, taskId: "sibling", archived: false }],
  });
  assert.deepEqual(result, { ok: true, task: { ...local, taskId: "sibling", archived: false } });
});

test("selection excludes self, archived targets, stale IDs and path-only remote collisions", () => {
  const candidates = [
    { ...local, taskId: "current", archived: false },
    { ...local, taskId: "archived", archived: true },
    { ...remote, taskId: "remote-task", archived: false },
  ];
  assert.deepEqual(
    selectCrossSessionTask({ caller: { ...local, taskId: "current" }, requestedTaskId: "current", candidates }),
    { ok: false, code: "same_task" },
  );
  assert.deepEqual(
    selectCrossSessionTask({ caller: { ...local, taskId: "current" }, requestedTaskId: "archived", candidates }),
    { ok: false, code: "archived" },
  );
  assert.deepEqual(
    selectCrossSessionTask({ caller: { ...local, taskId: "current" }, requestedTaskId: "remote-task", candidates }),
    { ok: false, code: "not_found" },
  );
  assert.deepEqual(
    selectCrossSessionTask({ caller: { ...local, taskId: "current" }, requestedTaskId: "removed", candidates }),
    { ok: false, code: "not_found" },
  );
});

test("recipient policy has explicit accept, hold, refuse and fail-closed fallback", () => {
  assert.equal(resolveCrossSessionInboundPolicy("accept"), "accept");
  assert.equal(resolveCrossSessionInboundPolicy("hold"), "hold");
  assert.equal(resolveCrossSessionInboundPolicy("refuse"), "refuse");
  assert.equal(resolveCrossSessionInboundPolicy(undefined), "hold");
  assert.equal(resolveCrossSessionInboundPolicy("future-value"), "hold");
  assert.equal(decideCrossSessionMessage("accept"), "admit");
  assert.equal(decideCrossSessionMessage("hold"), "hold");
  assert.equal(decideCrossSessionMessage("refuse"), "refuse");
});
