import assert from "node:assert/strict";
import test from "node:test";
import { PiNativeSessions } from "../src/external-agent/pi-native-sessions.ts";

for (const operation of ["clone", "new_session"] as const) {
  for (const failure of ["timeout", "malformed"] as const) {
    test(`${operation}: ${failure} after native mutation closes the uncertain owner`, async () => {
      let active = "parent";
      let closed = false;
      const sessions = new PiNativeSessions(async (body) => {
        if (body.type === "get_state") return { success: true, data: { sessionId: active, sessionFile: `/${active}.jsonl` } };
        if (body.type === operation) {
          active = "changed";
          if (failure === "timeout") throw new Error("RPC timed out after mutation");
          return { success: true, data: {} };
        }
        throw new Error(`Unexpected command ${body.type}`);
      }, async () => { closed = true; }, () => "Pi");
      await assert.rejects(operation === "clone" ? sessions.fork() : sessions.reset());
      assert.equal(active, "changed");
      assert.equal(closed, true);
    });
  }
}

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { piRpcDriver } from "../src/external-agent/pi-rpc-driver.ts";

for (const fault of ["none", "error", "ignore"]) {
  test(`native reset reconciles retained options before binding publication (${fault})`, async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-reset-coherence-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const session = await piRpcDriver({
      launch: { command: process.execPath, args: [fileURLToPath(new URL("./fixtures/pi-reset-coherence.row3115.mjs", import.meta.url))], env: { PI_RESET_FAULT: fault }, installHint: "fixture" },
      cwd, title: "Pi", agentId: "pi", clientVersion: "test", signal: new AbortController().signal,
      selectedOptions: { model: "fixture/reasoning", thinking: "low" }, notice: () => {},
    });
    t.after(() => session.close());
    assert.equal(session.optionState?.value("thinking"), "low");
    if (fault === "none") {
      assert.deepEqual(await session.resetSession!(), { sessionId: "reset" });
      assert.equal(session.sessionId, "reset");
      assert.equal(session.optionState?.value("thinking"), "low");
      assert.equal(session.isAlive, true);
    } else {
      await assert.rejects(session.resetSession!());
      assert.equal(session.sessionId, "parent", "failed reconciliation cannot publish the new session");
      assert.equal(session.isAlive, false);
    }
  });
}


import { piToolTitle, piToolResultText } from "../src/external-agent/pi-catalog.ts";

test("extracted tool mapping preserves empty RPC strings", () => {
  assert.equal(piToolTitle("bash", { command: "" }), "");
  assert.equal(piToolTitle("read", { path: "", file_path: "other" }), "read");
  assert.equal(piToolResultText({ content: [{ type: "text", text: "" }, { type: "text", text: "ok" }] }), "ok");
});
