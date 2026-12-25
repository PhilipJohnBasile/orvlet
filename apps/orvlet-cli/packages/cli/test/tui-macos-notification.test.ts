// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/tui-macos-notification.test.ts
// specs/tui.md, "Notifications": the `macos` method posts a native banner through /usr/bin/osascript
// with an argument vector. No test posts a real banner: the poster tests inject the runner, and the
// real runner is exercised with harmless commands (false, sleep, a missing file).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { runTuiCommand } from "../src/tui-command.ts";
import {
  appleScriptString,
  createMacosNotificationPoster,
  MACOS_NOTIFICATION_TIMEOUT_MS,
  MACOS_OSASCRIPT_PATH,
  macosNotificationArgs,
  runMacosNotificationCommand,
} from "../src/tui-macos-notification.ts";

test("the banner is one osascript argument vector with escaped AppleScript strings", () => {
  assert.deepEqual(macosNotificationArgs({ title: "Orvlet", text: "Orvlet: the turn finished." }), [
    "-e",
    'display notification "Orvlet: the turn finished." with title "Orvlet"',
  ]);
  assert.equal(appleScriptString('say "hi" \\ bye'), '"say \\"hi\\" \\\\ bye"');
  assert.equal(appleScriptString("a\nb\u0007c\u009bd"), '"a b c d"');
});

test("the poster exists only on macOS and reports whether osascript succeeded", async () => {
  assert.equal(createMacosNotificationPoster({ platform: "linux" }), undefined);
  assert.equal(createMacosNotificationPoster({ platform: "win32" }), undefined);
  const calls: Array<{ file: string; args: string[]; timeoutMs: number }> = [];
  let exitCode: number | null = 0;
  const post = createMacosNotificationPoster({
    platform: "darwin",
    runCommand: async (file, args, options) => {
      calls.push({ file, args, timeoutMs: options.timeoutMs });
      return { exitCode };
    },
  });
  assert.ok(post);
  assert.equal(await post({ title: "Orvlet", text: "Orvlet: approval needed." }), true);
  assert.deepEqual(calls, [{
    file: MACOS_OSASCRIPT_PATH,
    args: ["-e", 'display notification "Orvlet: approval needed." with title "Orvlet"'],
    timeoutMs: MACOS_NOTIFICATION_TIMEOUT_MS,
  }]);
  exitCode = 1;
  assert.equal(await post({ title: "Orvlet", text: "x" }), false);
  exitCode = null;
  assert.equal(await post({ title: "Orvlet", text: "x" }), false);
  const throwing = createMacosNotificationPoster({
    platform: "darwin",
    runCommand: async () => { throw new Error("spawn failed"); },
  });
  assert.equal(await throwing!({ title: "Orvlet", text: "x" }), false);
});

test("the real runner reports exit codes, a missing command and the deadline kill", async () => {
  assert.deepEqual(await runMacosNotificationCommand("/usr/bin/true", [], { timeoutMs: 5_000 }), { exitCode: 0 });
  assert.deepEqual(await runMacosNotificationCommand("/usr/bin/false", [], { timeoutMs: 5_000 }), { exitCode: 1 });
  assert.deepEqual(
    await runMacosNotificationCommand("/nonexistent/orvlet-osascript", [], { timeoutMs: 5_000 }),
    { exitCode: -1 },
  );
  const started = performance.now();
  assert.deepEqual(await runMacosNotificationCommand("/bin/sleep", ["30"], { timeoutMs: 200 }), { exitCode: null });
  assert.ok(performance.now() - started < 5_000, "the deadline killed the command");
});

test("the TUI command hands the poster and the SSH variables to the TUI", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-macos-notification-"));
  try {
    const posted: Array<{ title: string; text: string }> = [];
    const out = Object.assign(new PassThrough(), { isTTY: false });
    const code = await runTuiCommand(
      { stdout: out, stderr: new PassThrough(), stdin: new PassThrough() } as never,
      { noColor: true } as never,
      {
        cwd: () => home,
        env: { HOME: home, TERM_PROGRAM: "Apple_Terminal", SSH_TTY: "/dev/ttys009", SSH_CONNECTION: "a 1 b 22" },
        skipUserConfig: true,
        postMacosNotification: async (notification) => { posted.push(notification); return true; },
        runTui: async (options) => {
          assert.deepEqual(options.terminalEnv, {
            TERM_PROGRAM: "Apple_Terminal", SSH_CONNECTION: "a 1 b 22", SSH_TTY: "/dev/ttys009",
          });
          assert.equal(await options.postMacosNotification?.({ title: "Orvlet", text: "t" }), true);
          return 0;
        },
      },
      "macos-notification-test",
    );
    assert.equal(code, 0);
    assert.deepEqual(posted, [{ title: "Orvlet", text: "t" }]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
