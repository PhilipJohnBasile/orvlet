// Row 2560 against the real `orvlet acp` (specs/sdk-client-capabilities.md): starting a session
// that already has a run in progress reattaches to the live session instead of opening a second
// runtime, and a capability request reaches the first connected client that registered it or fails
// fast with an actionable message.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import {
  CLI_BUNDLE,
  cliBundleAvailable,
  createTestHome,
  startFakeModel,
  type FakeModel,
  type TestHome,
} from "../../../tests/support/headlessServer.ts";
import {
  OrvletAcpClient,
  OrvletCapabilityUnavailableError,
  OrvletClientCapabilityHub,
} from "../src/index.ts";

const skip = !cliBundleAvailable;
let model: FakeModel;
let home: TestHome;

before(async () => {
  if (skip) return;
  model = await startFakeModel([]);
  home = await createTestHome(model.port, "orvlet-sdk-row2560-");
});

after(async () => {
  if (skip) return;
  await model?.close();
  await home?.cleanup();
});

test("openSession reattaches to the session whose turn is running", { skip, timeout: 180_000 }, async () => {
  const client = await OrvletAcpClient.start({
    command: [process.execPath, CLI_BUNDLE],
    env: home.env,
    cwd: home.workspace,
  });
  try {
    const { sessionId } = await client.newSession({ cwd: home.workspace });
    model.script.push({ stall: true });
    const turn = client.startTurn(sessionId, "hold this turn open");
    const started = Date.now();
    while (model.turnRequests.length === 0 && Date.now() - started < 60_000) {
      await new Promise((done) => setTimeout(done, 100));
    }
    assert.equal(model.turnRequests.length, 1, "the run reached the model");
    const attached = await client.openSession({ cwd: home.workspace, sessionId });
    assert.equal(attached.sessionId, sessionId);
    assert.equal(attached.reattached, true, "the live session is reattached, not replaced");
    assert.equal(attached.running, true, "the running turn is reported");
    const second = await client.openSession({ cwd: home.workspace, sessionId });
    assert.equal(second.reattached, true);
    assert.equal(second.running, true);
    assert.equal(model.turnRequests.length, 1, "no second model request was started");
    await turn.interrupt();
    await turn.result().catch(() => undefined);

    // A session id that is not stored yet becomes a new session, never an error.
    const fresh = await client.openSession({ cwd: home.workspace });
    assert.equal(fresh.reattached, false);
    assert.ok(fresh.sessionId.length > 0);
  } finally {
    await client.close();
  }
});

test("capabilities go to the first connected client that registered them", { skip, timeout: 180_000 }, async () => {
  const hub = new OrvletClientCapabilityHub();
  const first = await OrvletAcpClient.start({
    command: [process.execPath, CLI_BUNDLE],
    env: home.env,
    cwd: home.workspace,
    capabilityHub: hub,
    clientName: "first-client",
  });
  const second = await OrvletAcpClient.start({
    command: [process.execPath, CLI_BUNDLE],
    env: home.env,
    cwd: home.workspace,
    capabilityHub: hub,
    clientName: "second-client",
  });
  try {
    const calls: string[] = [];
    first.registerCapability("showNotice", (params) => {
      calls.push("first");
      return { shown: params };
    });
    second.registerCapability("showNotice", () => {
      calls.push("second");
      return { shown: "second" };
    });
    assert.deepEqual(await first.requestCapability("showNotice", { text: "hello" }), { shown: { text: "hello" } });
    assert.deepEqual(calls, ["first"]);

    await first.close();
    assert.deepEqual(await second.requestCapability("showNotice", { text: "again" }), { shown: "second" });
    assert.deepEqual(calls, ["first", "second"]);
    await second.close();
    await assert.rejects(
      () => hub.request("showNotice", {}),
      (error: unknown) => {
        assert.ok(error instanceof OrvletCapabilityUnavailableError);
        assert.match(error.message, /no connected client/u);
        assert.match(error.message, /registerCapability\("showNotice"/u);
        return true;
      },
    );
  } finally {
    await first.close().catch(() => undefined);
    await second.close().catch(() => undefined);
  }
});
