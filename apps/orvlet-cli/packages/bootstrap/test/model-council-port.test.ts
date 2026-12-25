import assert from "node:assert/strict";
import test from "node:test";
import {
  orvletConveneCouncilCancelledNotificationParamsSchema,
  orvletConveneCouncilRequestParamsSchema,
  orvletProtocolMethods,
  orvletProtocolNotifications,
} from "@orvlet/shared/orvlet-protocol";
import { createProtocolModelCouncilPort } from "../src/orvlet-protocol/model-council-port.ts";
import { ProtocolRequestError, type OrvletProtocolAgentServerContext } from "../src/orvlet-protocol/server-types.ts";

const workspace = { workspacePath: "/project", workspaceKey: "local-project", workspaceIdentity: "local-project" };
const input = { prompt: "Review the decision", preset: "decision" as const };

test("stop notifies the owning host once with the same request and exact workspace binding", async () => {
  const controller = new AbortController();
  const reason = new Error("User stopped");
  let scope: unknown;
  const cancellations: unknown[] = [];
  const requestClient: OrvletProtocolAgentServerContext["requestClient"] = (method, params, _schema, options) => {
    assert.equal(method, orvletProtocolMethods.interactionConveneCouncil);
    const { requestId, sessionId, workspace, prompt } = orvletConveneCouncilRequestParamsSchema.parse(params);
    assert.equal(prompt, input.prompt);
    assert.equal(options?.signal, controller.signal);
    scope = { requestId, sessionId, workspace };
    return new Promise((_resolve, reject) =>
      options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true }));
  };
  const port = createProtocolModelCouncilPort({
    requestClient,
    notify(notification) {
      assert.equal(notification.method, orvletProtocolNotifications.conveneCouncilCancelled);
      cancellations.push(orvletConveneCouncilCancelledNotificationParamsSchema.parse(notification.params));
    },
  }, workspace);
  const pending = port.convene({ input, sessionId: "session", abortSignal: controller.signal });
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
  assert.deepEqual(cancellations, [scope]);
  await assert.rejects(port.convene({ input, sessionId: "session", abortSignal: controller.signal }), (error) => error === reason);
  assert.deepEqual(cancellations, [scope]);
});

test("a host without the tool method is reported as unavailable", async () => {
  const port = createProtocolModelCouncilPort({
    requestClient: async () => { throw new ProtocolRequestError(-32601, "Method not found"); },
    notify() { assert.fail("There is no active host request to cancel."); },
  }, workspace);
  const result = await port.convene({ input, sessionId: "session" });
  assert.equal(!result.ok && result.code, "unavailable");
});
