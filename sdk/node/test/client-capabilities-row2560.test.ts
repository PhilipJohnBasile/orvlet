// Row 2560 (specs/sdk-client-capabilities.md): capability requests reach the first connected client
// that registered them, never a disconnected one and never more than one, and fail fast with an
// actionable message when nothing can serve them.
import assert from "node:assert/strict";
import test from "node:test";
import {
  OrvletCapabilityUnavailableError,
  OrvletClientCapabilityHub,
} from "../src/client-capabilities.ts";

function client(name: string, connected = true) {
  return { name, capabilityClientName: name, capabilityConnected: connected };
}

test("the first connected registration answers, in registration order", async () => {
  const hub = new OrvletClientCapabilityHub();
  const first = client("first");
  const second = client("second");
  const calls: string[] = [];
  hub.register(first, "openFile", (params) => {
    calls.push("first");
    return { handled: "first", params };
  });
  hub.register(second, "openFile", () => {
    calls.push("second");
    return { handled: "second" };
  });
  assert.deepEqual(await hub.request("openFile", { path: "a.ts" }), { handled: "first", params: { path: "a.ts" } });
  assert.deepEqual(calls, ["first"]);
  assert.equal(hub.canServe("openFile"), true);
});

test("a disconnected client is skipped; only the next connected one receives it", async () => {
  const hub = new OrvletClientCapabilityHub();
  const gone = client("gone", false);
  const live = client("live");
  hub.register(gone, "notify", () => ({ handled: "gone" }));
  hub.register(live, "notify", () => ({ handled: "live" }));
  assert.deepEqual(await hub.request("notify", {}), { handled: "live" });
  gone.capabilityConnected = true; // readonly in the interface; the test object is mutable
  assert.deepEqual(await hub.request("notify", {}), { handled: "gone" });
});

test("nothing connected fails at once, names the clients and says how to register", async () => {
  const hub = new OrvletClientCapabilityHub();
  hub.register(client("sleeping", false), "requestApproval", () => "never");
  await assert.rejects(
    () => hub.request("requestApproval", {}),
    (error: unknown) => {
      assert.ok(error instanceof OrvletCapabilityUnavailableError);
      assert.equal(error.capability, "requestApproval");
      assert.deepEqual(error.registeredClients, ["sleeping"]);
      assert.match(error.message, /no connected client/u);
      assert.match(error.message, /registerCapability\("requestApproval", handler\)/u);
      return true;
    },
  );
  await assert.rejects(
    () => hub.request("unknownCapability", {}),
    (error: unknown) => error instanceof OrvletCapabilityUnavailableError && /No client has registered it/u.test(error.message),
  );
});

test("re-registering on one client replaces that client's handler and unregistering removes it", async () => {
  const hub = new OrvletClientCapabilityHub();
  const owner = client("owner");
  const disposeOld = hub.register(owner, "showDiff", () => "old");
  hub.register(owner, "showDiff", () => "new");
  assert.equal(await hub.request("showDiff", {}), "new");
  disposeOld();
  // Disposing the replaced registration must not remove the newer one.
  assert.equal(await hub.request("showDiff", {}), "new");
  hub.clear();
  await assert.rejects(() => hub.request("showDiff", {}), OrvletCapabilityUnavailableError);
});
