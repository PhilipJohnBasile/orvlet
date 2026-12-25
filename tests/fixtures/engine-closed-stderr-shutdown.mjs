// Regression for the engine's shutdown after its supervisor is gone (specs/orvlet-engine.md,
// "Lifecycle"): a real orvlet-engine binary is started over stdio, its stderr pipe is closed by the
// reader, and then control input ends. The engine must stop and exit 0; before the fix it aborted
// (SIGABRT) because writing to the closed stderr raised an Objective-C exception. No model is loaded.
//   node tests/fixtures/engine-closed-stderr-shutdown.mjs <orvlet-engine binary>
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const binary = process.argv[2];
assert.ok(binary, "usage: node engine-closed-stderr-shutdown.mjs <orvlet-engine binary>");
const home = mkdtempSync(join(tmpdir(), "orvlet-closed-stderr-"));
try {
  const child = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, HOME: home } });
  child.stdin.on("error", () => {});
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  const ready = new Promise((resolve, reject) => {
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (JSON.parse(line).type === "ready") resolve();
    });
    child.on("exit", (code, signal) =>
      reject(new Error(`the engine exited before ready (${code ?? signal}): ${stderr.slice(-2000)}`)));
  });
  child.stdin.write(`${JSON.stringify({ type: "hello", protocol: 1, token: randomBytes(32).toString("hex"),
    options: { idleUnloadSeconds: 0, promptReuse: true, stateDirectory: join(home, "state"), modelsDirectory: join(home, "models"), home } })}\n`);
  await ready;
  // The supervisor's side of stderr goes away first, as when the supervising process dies.
  child.stderr.destroy();
  child.stdin.end();
  const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
  const result = await exited;
  clearTimeout(timer);
  console.log(JSON.stringify(result));
  assert.deepEqual(result, { code: 0, signal: null }, "the engine exits cleanly when its stderr reader is gone");
} finally {
  rmSync(home, { recursive: true, force: true });
}
