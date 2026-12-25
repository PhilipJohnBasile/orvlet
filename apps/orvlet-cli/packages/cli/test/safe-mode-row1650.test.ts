// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/safe-mode-row1650.test.ts
// `orvlet --safe-mode` (specs/safe-mode.md; ledger row 1650): the built CLI runs `-p` against a
// scripted model on 127.0.0.1 in an isolated home whose user config holds a deliberately broken
// UserPromptSubmit hook. With --safe-mode the notice is printed, the hook never runs and the run
// still answers; the same run without the switch runs the hook again. The TUI status script runner
// refuses to run a script in safe mode. Needs the CLI bundle (`node scripts/build.mjs` in the CLI package).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { SAFE_MODE_ENV, SAFE_MODE_NOTICE, safeModeRelaunchArgs } from "@orvlet/shared/safe-mode";
import { createTuiStatusScriptSession } from "../src/tui-status-script.ts";
import { CLI_BUNDLE, createIsolatedHome, runCli, startFakeModel } from "./headless-harness.ts";

const skip = existsSync(CLI_BUNDLE) ? false : "build the CLI bundle first";

test("--safe-mode skips a broken hook for that run only", { skip, timeout: 120_000 }, async () => {
  const model = await startFakeModel([{ text: "Safe." }, { text: "Normal." }]);
  const home = await createIsolatedHome(model.port);
  try {
    const marker = join(home.home, "hook-ran.txt");
    const hook = join(home.home, "broken-hook.cjs");
    await writeFile(hook, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran"); process.exit(1);\n`);
    await writeFile(
      join(home.home, ".orvlet", "cli", "config.json"),
      JSON.stringify({
        hooks: {
          enabled: true,
          events: { UserPromptSubmit: [{ hooks: [{ type: "command", command: `"${process.execPath}" "${hook}"` }] }] },
        },
      }),
    );
    const safe = await runCli(["--safe-mode", "-p", "Hello", "--cwd", home.workspace], { env: home.env, cwd: home.workspace });
    assert.equal(safe.code, 0, safe.stderr);
    assert.match(safe.stdout, /Safe\./u);
    assert.ok(safe.stderr.includes(SAFE_MODE_NOTICE), safe.stderr);
    assert.equal(existsSync(marker), false, "the hook did not run in safe mode");

    const normal = await runCli(["-p", "Hello", "--cwd", home.workspace], { env: home.env, cwd: home.workspace });
    assert.equal(normal.code, 0, normal.stderr);
    assert.equal(normal.stderr.includes(SAFE_MODE_NOTICE), false);
    assert.equal(existsSync(marker), true, "a normal run runs the hook again");
    await rm(marker, { force: true });
  } finally {
    await model.close();
    await home.cleanup();
  }
});

test("the status script runner runs nothing in safe mode", async () => {
  const session = createTuiStatusScriptSession({ cwd: process.cwd(), env: { [SAFE_MODE_ENV]: "1", PATH: process.env.PATH } });
  try {
    const result = await session.run(["/bin/echo", "status"] as never, {} as never, new AbortController().signal);
    assert.deepEqual(result, { status: "error", reason: "off in safe mode" });
  } finally {
    await session.dispose();
  }
});

test("a relaunch adds or removes only the safe-mode switch", () => {
  assert.deepEqual(safeModeRelaunchArgs(["--inspect", "x"], true), ["--inspect", "x", "--safe-mode"]);
  assert.deepEqual(safeModeRelaunchArgs(["--safe-mode", "--inspect"], false), ["--inspect"]);
  assert.deepEqual(safeModeRelaunchArgs(["--safe-mode"], true), ["--safe-mode"]);
});
