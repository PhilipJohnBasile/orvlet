import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { ServiceCollection } from "@orvlet/services";
import { createHttpServer } from "../src/http.js";

test("API routes enforce 1 MiB before parsing or issuing a capability", async (t) => {
  const server = createHttpServer(new ServiceCollection(), 0, { host: "127.0.0.1" });
  await once(server, "listening");
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const limit = 1_048_576;
  for (const path of ["/api/connect-remote", "/api/rpc-host-capability"]) {
    for (const declared of [true, false]) {
      const req = request({ host: "127.0.0.1", port, path, method: "POST",
        headers: declared ? { "content-length": limit + 1 } : { "transfer-encoding": "chunked" },
      });
      const response = once(req, "response");
      req.setTimeout(3000, () => req.destroy(new Error("413 required before end of body")));
      req.flushHeaders();
      if (!declared) {
        req.write(Buffer.alloc(limit));
        req.write(Buffer.from([32]));
      }
      const [res] = await response;
      assert.equal(res.statusCode, 413);
      assert.equal(res.headers.connection, "close");
      res.resume();
      req.destroy();
    }
    const req = request({ host: "127.0.0.1", port, path, method: "POST" });
    const response = once(req, "response");
    req.end("{}".padEnd(limit));
    const [accepted] = await response;
    accepted.resume();
    assert.equal(accepted.statusCode, path.endsWith("remote") ? 400 : 200);
  }
});

test("web login grants web access while reserving desktop tickets for native credentials", async (t) => {
  const authToken = "local-test-host";
  const server = createHttpServer(new ServiceCollection(), 0, { host: "127.0.0.1", authToken, oneTimeLoginCode: "login" });
  await once(server, "listening");
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const login = await fetch(origin + "/?login=login", { redirect: "manual" });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  assert.ok(!cookie.includes(authToken));
  assert.equal((await fetch(origin + "/api/server-info", { headers: { cookie } })).status, 200);
  const ticket = "/api/rpc-host-capability";
  for (const [path, headers, expected] of [
    [ticket, { cookie }, 403],
    [ticket + "?token=" + cookie.split("=")[1], {}, 401],
    [ticket + "?token=" + authToken, { origin }, 403],
    [ticket + "?token=" + authToken, {}, 200],
  ] as const) {
    const req = request(origin + path, { method: "POST", headers });
    const response = once(req, "response");
    req.end();
    const [res] = await response;
    res.resume();
    assert.equal(res.statusCode, expected);
  }
});

test("web RPC refuses secret-reference answers and script writes before invoking services", async () => {
  const { webRpcAdmission } = await import("../src/webRpcAdmission.js");
  const { ServiceChannels } = await import("@orvlet/shared");
  const channels = new Map<string, import("@orvlet/rpc").IServerChannel>();
  const web = webRpcAdmission({ registerChannel: (name, channel) => channels.set(name, channel) });
  const calls: string[] = [];
  for (const name of [ServiceChannels.OrvletAgent, ServiceChannels.WorkspaceTasks, ServiceChannels.Environments, ServiceChannels.Credential, ServiceChannels.SecretRequests]) {
    web.registerChannel(name, { listen: () => assert.fail(), call: async <T>(_ctx: string, method: string) => {
      calls.push(method);
      return true as T;
    } });
  }
  assert.equal(channels.has(ServiceChannels.SecretRequests), false);
  assert.equal(channels.has(ServiceChannels.Credential), false);
  const agent = channels.get(ServiceChannels.OrvletAgent)!;
  const answer = (value: unknown) => [{ envelope: { type: "resolveInteraction", payload: { answer: value } } }];
  await assert.rejects(agent.call("", "sendConversationCommandV4", answer({ secretReferences: { field: "ref" } })), /provider-management/);
  for (const method of ["createAutomation", "updateAutomation", "deleteAutomation", "saveSavedWorkflowScript"]) {
    await assert.rejects(agent.call("", method), /task-operation/);
  }
  await assert.rejects(channels.get(ServiceChannels.Environments)!.call("", "setWorkspaceActions"), /task-operation/);
  await assert.rejects(channels.get(ServiceChannels.WorkspaceTasks)!.call("", "savePipeline"), /task-operation/);
  await agent.call("", "sendConversationCommandV4", answer({ freeText: "ok" }));
  await agent.call("", "listAutomations");
  assert.deepEqual(calls, ["sendConversationCommandV4", "listAutomations"]);
});
