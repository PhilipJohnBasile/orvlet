// Checks and watcher scripts (packages/services/src/git/verifyCommand.ts): the agent's shell
// environment policy, and processes that leave their process group being ended with the check.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runVerifyCommand } from "../src/git/verifyCommand.js";
import { testCheckSandbox } from "./fixtures/checkSandbox.js";
import { makeTempDir } from "./fixtures/gitRepoFixture.js";

const darwin = { skip: process.platform !== "darwin" };

test("a check gets the agent's environment policy: secret-looking variables are removed", darwin, async () => {
  const temp = await makeTempDir("orvlet-check-env-");
  try {
    const env = { ...process.env, GITHUB_TOKEN: "ghp_secretvalue", OPENAI_API_KEY: "sk-secret", ORVLET_PLAIN_SETTING: "visible" };
    const result = await runVerifyCommand('printf "%s|%s|%s" "${GITHUB_TOKEN:-none}" "${OPENAI_API_KEY:-none}" "$ORVLET_PLAIN_SETTING"', temp.path, {
      workspace: { workspacePath: temp.path },
      sandbox: testCheckSandbox(),
      env,
    });
    assert.equal(result.stdout, "none|none|visible");
    // An allowlisted secret passes, as for the agent's commands.
    const allowed = await runVerifyCommand('printf "%s" "${GITHUB_TOKEN:-none}"', temp.path, {
      workspace: { workspacePath: temp.path },
      sandbox: async () => ({ ...(await testCheckSandbox()({ workspacePath: temp.path })), environment: { inherit: "all", secretAllowlist: ["GITHUB_TOKEN"] } }),
      env,
    });
    assert.equal(allowed.stdout, "ghp_secretvalue");
  } finally {
    await temp.cleanup();
  }
});

test("a check returns promptly, and a group member that ignores SIGTERM is killed after the timeout", darwin, async () => {
  const temp = await makeTempDir("orvlet-check-group-");
  try {
    const started = Date.now();
    const quick = await runVerifyCommand("true", temp.path, { workspace: { workspacePath: temp.path }, sandbox: testCheckSandbox() });
    assert.equal(quick.ok, true);
    assert.ok(Date.now() - started < 3_000);
    const pidFile = join(temp.path, "pid");
    // A member of the check's own process group that ignores SIGTERM.
    const stubborn = `/usr/bin/perl -e '$SIG{TERM}="IGNORE"; open P,">","${pidFile}"; print P $$; close P; sleep 60' & sleep 60`;
    const result = await runVerifyCommand(stubborn, temp.path, { workspace: { workspacePath: temp.path }, sandbox: testCheckSandbox(), timeoutMs: 1_000 });
    assert.equal(result.timedOut, true);
    const pid = Number(await readFile(pidFile, "utf8"));
    let alive = true;
    for (let attempt = 0; attempt < 100 && alive; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, "the SIGTERM-ignoring member is killed by the group kill");
  } finally {
    await temp.cleanup();
  }
});
