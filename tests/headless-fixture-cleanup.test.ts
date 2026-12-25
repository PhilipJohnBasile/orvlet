// specs/headless-server.md: failed startup cannot retain a fake-model listener.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { connect } from "node:net";
import { promisify } from "node:util";
import test from "node:test";
import { cliBundleAvailable, REPO_ROOT } from "./support/headlessServer.ts";

const exec = promisify(execFile);
test("failed CLI startup closes its fake HTTP model and the test exits promptly", { skip: !cliBundleAvailable, timeout: 20000 }, async () => {
  let output = "";
  await assert.rejects(exec(process.execPath, ["--import", "tsx", "tests/fixtures/headless-startup-failure.mjs"], {
    cwd: REPO_ROOT, timeout: 15000, env: process.env,
  }), (error: unknown) => {
    const failed = error as Error & { code?: number; killed?: boolean; stdout?: string; stderr?: string };
    assert.equal(failed.killed, false, "the failed test exits without the watchdog killing it");
    assert.equal(failed.code, 1);
    output = `${failed.stdout ?? ""}\n${failed.stderr ?? ""}`;
    assert.match(output, /orvlet serve did not start/u);
    return true;
  });
  const port = Number(/FIXTURE_MODEL_PORT=(\d+)/u.exec(output)?.[1]);
  assert.ok(port > 0);
  await new Promise<void>((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => { socket.destroy(); reject(new Error("The fake model listener leaked")); });
    socket.once("error", () => { socket.destroy(); resolve(); });
  });
});
