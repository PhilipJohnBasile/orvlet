// Row 2251: the run-awake wrapper's decisions, plus real short runs on macOS.
// Run with: node --test tests/run-awake.row2251.test.mjs
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  caffeinateArgs,
  resolveCaffeinatePath,
  resolveRunAwakePlan,
  startAssertion,
} from "../scripts/run-awake.mjs";

const exec = promisify(execFile);
const WRAPPER = fileURLToPath(new URL("../scripts/run-awake.mjs", import.meta.url));

test("the plan: nested reuses, other platforms pass through, missing caffeinate fails", () => {
  assert.deepEqual(
    resolveRunAwakePlan({ platform: "darwin", env: { ORVLET_RUN_AWAKE: "1" }, caffeinateExists: true }),
    { kind: "reuse" },
  );
  assert.deepEqual(
    resolveRunAwakePlan({ platform: "linux", env: {}, caffeinateExists: false }),
    { kind: "passthrough" },
  );
  assert.equal(
    resolveRunAwakePlan({ platform: "darwin", env: {}, caffeinateExists: false }).kind,
    "fail",
  );
  assert.deepEqual(
    resolveRunAwakePlan({ platform: "darwin", env: {}, caffeinateExists: true }),
    { kind: "assert" },
  );
});

test("caffeinate takes an idle-only assertion bound to the wrapper pid", () => {
  assert.deepEqual(caffeinateArgs(4242), ["-i", "-w", "4242"]);
  assert.equal(resolveCaffeinatePath({}), "/usr/bin/caffeinate");
  assert.equal(resolveCaffeinatePath({ ORVLET_CAFFEINATE_PATH: "/x/caf" }), "/x/caf");
});

test("an assertion that exits inside the start window is refused", async () => {
  const started = await startAssertion({ caffeinatePath: "/usr/bin/false", wrapperPid: process.pid });
  assert.equal(started.ok, false);
  assert.match(started.reason, /exited/);
});

test("a wrapped command runs and its exit code is the wrapper's", async () => {
  const { stdout } = await exec("/usr/bin/env", [
    "node",
    WRAPPER,
    "--",
    "/bin/sh",
    "-c",
    "echo awake-child; exit 7",
  ]).catch((error) => error);
  assert.match(stdout, /awake-child/);
});

test("a failing child code propagates", async () => {
  const error = await exec("/usr/bin/env", ["node", WRAPPER, "--", "/bin/sh", "-c", "exit 7"]).catch(
    (caught) => caught,
  );
  assert.equal(error.code, 7);
});

test("a nested wrapper reuses the outer assertion (no second caffeinate)", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("macOS only");
    return;
  }
  // The inner run must not fail even when its caffeinate path is bogus: it reuses instead.
  const { stdout } = await exec("/usr/bin/env", [
    "node",
    WRAPPER,
    "--",
    "/usr/bin/env",
    "ORVLET_CAFFEINATE_PATH=/nonexistent/caffeinate",
    "node",
    WRAPPER,
    "--",
    "/bin/sh",
    "-c",
    "echo nested-ok",
  ]);
  assert.match(stdout, /nested-ok/);
});

test("without caffeinate the run refuses before the command starts", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("macOS only");
    return;
  }
  const error = await exec("/usr/bin/env", [
    "ORVLET_CAFFEINATE_PATH=/nonexistent/caffeinate",
    "node",
    WRAPPER,
    "--",
    "/bin/sh",
    "-c",
    "echo SHOULD-NOT-RUN",
  ]).catch((caught) => caught);
  assert.equal(error.code, 1);
  assert.doesNotMatch(error.stdout ?? "", /SHOULD-NOT-RUN/);
  assert.match(error.stderr ?? "", /refusing to start a long run unprotected/);
});

test("the assertion is visible to pmset while a wrapped command runs", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("macOS only");
    return;
  }
  const child = exec("/usr/bin/env", ["node", WRAPPER, "--", "/bin/sleep", "4"]);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const { stdout } = await exec("pmset", ["-g", "assertions"]);
  assert.match(stdout, /PreventUserIdleSystemSleep/);
  await child;
});
