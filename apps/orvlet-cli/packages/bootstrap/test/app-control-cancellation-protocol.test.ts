import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletProtocolNotification, OrvletWorkspaceRef } from "@orvlet/shared";
import { createProtocolAppControlPort } from "../src/orvlet-protocol/app-control-port.js";
import { ProtocolRequestError } from "../src/orvlet-protocol/server-types.js";
import type { OrvletProtocolAgentServerContext } from "../src/orvlet-protocol/server-types.js";
const workspace: OrvletWorkspaceRef = { workspacePath: "/private/test", workspaceKey: "/private/test" };
function fixture(mode: "pending" | "success" | "throw-notify" = "pending") {
  const sent: Array<{ method: string; params: unknown }> = []; const cancellations: OrvletProtocolNotification[] = [];
  const requestClient: OrvletProtocolAgentServerContext["requestClient"] = (method, params, schema, options) => {
    sent.push({ method, params });
    return new Promise((resolve, reject) => {
      const cleanup = () => options?.signal?.removeEventListener("abort", abort);
      const abort = () => { cleanup(); reject(options?.signal?.reason); };
      options?.signal?.addEventListener("abort", abort, { once: true });
      if (options?.signal?.aborted) abort();
      if (mode === "success") { cleanup(); resolve(schema.parse({ ok: true, message: "Task reached idle", taskIdle: true })); }
    });
  };
  const port = createProtocolAppControlPort({ requestClient, notify(notification) { cancellations.push(notification); if (mode === "throw-notify") throw new Error("Closed control transport"); } }, workspace);
  return { port, sent, cancellations };
}
test("pre-aborted wait emits neither request nor cancellation", async () => {
  const f = fixture(); const c = new AbortController(); const reason = new Error("Caller stopped"); c.abort(reason);
  await assert.rejects(f.port.execute({ sessionId: "sender", operation: { kind: "wait_task_idle", taskId: "target" }, abortSignal: c.signal }), error => error === reason);
  assert.deepEqual(f.sent, []); assert.deepEqual(f.cancellations, []);
});
for (const mode of ["pending", "throw-notify"] as const) test(`issued wait cancellation preserves caller error (${mode})`, async () => {
  const f = fixture(mode); const c = new AbortController(); const reason = new Error("Original caller abort");
  const pending = f.port.execute({ sessionId: "sender", operation: { kind: "wait_task_idle", taskId: "target" }, abortSignal: c.signal });
  assert.equal(f.sent.length, 1); c.abort(reason); c.abort(new Error("Duplicate")); await assert.rejects(pending, error => error === reason);
  assert.equal(f.cancellations.length, 1); assert.equal(f.cancellations[0]?.method, "interaction/appControlCancelled");
  const request = f.sent[0]?.params as { requestId: string; sessionId: string };
  assert.deepEqual(f.cancellations[0]?.params, { workspace, sessionId: request.sessionId, requestId: request.requestId });
});
test("ordinary completion detaches cancellation and a non-wait operation has no cancel effect", async () => {
  const f = fixture("success"); const c = new AbortController();
  const result = await f.port.execute({ sessionId: "sender", operation: { kind: "wait_task_idle", taskId: "target" }, abortSignal: c.signal });
  assert.equal(result.ok, true); c.abort(); assert.deepEqual(f.cancellations, []);
  const g = fixture(); const d = new AbortController(); const pending = g.port.execute({ sessionId: "sender", operation: { kind: "list_tasks" }, abortSignal: d.signal }); d.abort(); await assert.rejects(pending); assert.deepEqual(g.cancellations, []);
});

test("in-request abort is notified after issuance and preserves the server cancellation contract", async () => {
  const controller = new AbortController();
  const events: string[] = [];
  // The existing server abort handler uses this public error type/code rather than signal.reason.
  const error = new ProtocolRequestError(-32021, "Client request cancelled: interaction/appControl");
  const requestClient: OrvletProtocolAgentServerContext["requestClient"] = () => {
    events.push("request issued");
    controller.abort(new Error("Tool stopped"));
    return Promise.reject(error);
  };
  const port = createProtocolAppControlPort({ requestClient, notify() {
    events.push("cancel issued");
    throw new Error("Notification transport closed");
  } }, workspace);
  await assert.rejects(port.execute({ sessionId: "sender", operation: { kind: "wait_task_idle", taskId: "target" }, abortSignal: controller.signal }), failure => failure === error);
  assert.equal(error.code, -32021);
  assert.deepEqual(events, ["request issued", "cancel issued"]);
});
