import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import xterm from "@xterm/xterm";
import { runTuiCommand } from "../src/tui-command.ts";
import {
  createTuiTerminalTitleSession,
  sanitizeTuiTerminalTitle,
  supportsTuiTerminalTitle,
} from "../src/tui-terminal-title.ts";

const SAVE = "\u001b[22;2t";
const RESTORE = "\u001b[23;2t";
const osc = (text: string) => `\u001b]2;${text}\u001b\\`;

function output(isTTY = true) {
  const chunks: string[] = [];
  const stream = Object.assign(new PassThrough(), { isTTY });
  stream.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
  return { stream: stream as unknown as NodeJS.WriteStream, chunks };
}

test("restorable title capability excludes unsupported streams and terminal multiplexers", () => {
  const out = output();
  for (const env of [
    { TERM_PROGRAM: "iTerm.app" },
    { TERM_PROGRAM: "kitty" },
    { TERM: "xterm-kitty" },
    { XTERM_VERSION: "XTerm(401)" },
  ]) {
    assert.equal(supportsTuiTerminalTitle(out.stream, env), true);
  }
  for (const env of [
    {},
    { TERM: "xterm-256color" },
    { TERM_PROGRAM: "Apple_Terminal" },
    { TERM_PROGRAM: "WezTerm" },
    { TERM_PROGRAM: "ghostty" },
    { TERM_PROGRAM: "vscode" },
    { TERM_PROGRAM: "iTerm.app", TMUX: "/tmp/tmux/socket" },
    { TERM_PROGRAM: "kitty", STY: "session" },
    { TERM_PROGRAM: "iTerm.app", TERM: "screen-256color" },
    { TERM_PROGRAM: "kitty", TERM: "tmux-256color" },
    { TERM_PROGRAM: "iTerm.app", TERM: "dumb" },
  ]) {
    const session = createTuiTerminalTitleSession(out.stream, env);
    assert.equal(session.supported, false);
    session.update("Orvlet");
    session.update(undefined);
    session.dispose();
  }
  const redirected = output(false);
  const session = createTuiTerminalTitleSession(redirected.stream, { TERM_PROGRAM: "iTerm.app" });
  session.update("Orvlet");
  session.dispose();
  assert.deepEqual(out.chunks, []);
  assert.deepEqual(redirected.chunks, []);
});

test("title bytes save once, update without duplicate writes, restore once, and support re-enabling", () => {
  const out = output();
  const session = createTuiTerminalTitleSession(out.stream, { TERM_PROGRAM: "iTerm.app" });
  session.update(undefined);
  assert.deepEqual(out.chunks, []);
  session.update("Orvlet · workspace · Ready");
  session.update("Orvlet · workspace · Ready");
  session.update("Orvlet · workspace · Working");
  session.update(undefined);
  session.update(undefined);
  session.update("Orvlet · model");
  session.dispose();
  session.dispose();
  session.update("ignored after disposal");
  assert.deepEqual(out.chunks, [
    SAVE,
    osc("Orvlet · workspace · Ready"),
    osc("Orvlet · workspace · Working"),
    RESTORE,
    SAVE,
    osc("Orvlet · model"),
    RESTORE,
  ]);
});

test("title output strips controls and format characters and bounds Unicode without splitting code points", () => {
  const hostile = "  Orvlet\u001b]52;c;payload\u0007\u009c\r\n\t\u202e\u200b   🐈  ";
  assert.equal(sanitizeTuiTerminalTitle(hostile), "Orvlet]52;c;payload 🐈");
  const allControls = Array.from({ length: 160 }, (_, code) => String.fromCodePoint(code)).join("");
  assert.doesNotMatch(sanitizeTuiTerminalTitle(allControls), /[\p{Cc}\p{Cf}]/u);
  const bounded = sanitizeTuiTerminalTitle("🐈".repeat(200));
  assert.equal(Array.from(bounded).length, 160);
  assert.equal(bounded, "🐈".repeat(160));
  const out = output();
  const session = createTuiTerminalTitleSession(out.stream, { TERM: "xterm-kitty" });
  session.update(hostile);
  session.update("\u001b\u0007\u009c");
  session.dispose();
  assert.deepEqual(out.chunks, [SAVE, osc("Orvlet]52;c;payload 🐈"), RESTORE]);
});

test("the existing xterm.js parser consumes live title output and restores its saved title", async () => {
  // A real parser without a desktop window. xterm.js disables title-stack operations by default;
  // enabling these options models a terminal with the documented capability.
  const terminal = new xterm.Terminal({ windowOptions: { pushTitle: true, popTitle: true } });
  let title = "";
  terminal.onTitleChange((next) => {
    title = next;
  });
  const write = (bytes: string) =>
    new Promise<void>((resolve) => {
      terminal.write(bytes, resolve);
    });
  const out = output();
  const session = createTuiTerminalTitleSession(out.stream, { XTERM_VERSION: "XTerm(401)" });
  const drain = async () => {
    for (const chunk of out.chunks.splice(0)) await write(chunk);
  };
  try {
    await write(osc("User's original 🐈 title"));
    session.update("Orvlet · repo · Ready");
    await drain();
    assert.equal(title, "Orvlet · repo · Ready");
    session.update("Orvlet · repo · Working");
    await drain();
    assert.equal(title, "Orvlet · repo · Working");
    session.update(undefined);
    await drain();
    assert.equal(title, "User's original 🐈 title");
    await write(osc("User changed title while disabled"));
    session.update("Orvlet · model\u001b]52;c;payload\u0007");
    await drain();
    assert.equal(title, "Orvlet · model]52;c;payload");
    session.dispose();
    await drain();
    assert.equal(title, "User changed title while disabled");
  } finally {
    session.dispose();
    terminal.dispose();
  }
});

test("the CLI forwards actual terminal support to the reachable preference command", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-title-capability-"));
  try {
    for (const supported of [true, false]) {
      const out = output();
      const err = output(false);
      const code = await runTuiCommand(
        { stdout: out.stream, stderr: err.stream, stdin: new PassThrough() as never } as never,
        { noColor: true } as never,
        {
          cwd: () => home,
          env: { HOME: home, TERM_PROGRAM: supported ? "iTerm.app" : "Apple_Terminal" },
          skipUserConfig: true,
          runTui: async (options) => {
            const result = await options.submitPrompt("/title status", {
              abortSignal: new AbortController().signal,
            });
            assert.deepEqual(result.tuiPreferences, { terminalTitle: ["status"] });
            assert.match(
              result.response,
              supported
                ? /current terminal supports restorable title updates/u
                : /current terminal does not support restorable titles; its title is unchanged/u,
            );
            options.setTerminalTitle?.("Orvlet · Ready");
            return 0;
          },
        },
        "title-test",
      );
      assert.equal(code, 0, err.chunks.join(""));
      assert.deepEqual(out.chunks, supported ? [SAVE, osc("Orvlet · Ready"), RESTORE] : []);
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("the CLI restores the title on normal exit, renderer failure, and each handled shutdown signal", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-title-lifecycle-"));
  try {
    for (const scenario of ["normal", "failure", "SIGINT", "SIGTERM", "SIGHUP"] as const) {
      const out = output();
      const err = output(false);
      const shutdown = Object.assign(new EventEmitter(), { platform: process.platform });
      let finishShutdown: ((code: number) => void) | undefined;
      const exited = new Promise<number>((resolve) => {
        finishShutdown = resolve;
      });
      const code = await runTuiCommand(
        { stdout: out.stream, stderr: err.stream, stdin: new PassThrough() as never } as never,
        { noColor: true } as never,
        {
          cwd: () => home,
          env: { HOME: home, TERM_PROGRAM: "iTerm.app" },
          skipUserConfig: true,
          shutdownProcess: shutdown,
          exitProcess: (exitCode) => finishShutdown?.(exitCode),
          runTui: async (options) => {
            assert.equal(typeof options.setTerminalTitle, "function");
            options.setTerminalTitle?.("Orvlet · Ready");
            if (scenario === "failure") throw new Error("fixture renderer failure");
            if (scenario !== "normal") {
              shutdown.emit(scenario);
              assert.equal(await exited, { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[scenario]);
              assert.equal(
                out.chunks.at(-1),
                RESTORE,
                "restored before the shutdown exit callback",
              );
            }
            return 0;
          },
        },
        "title-test",
      );
      assert.equal(code, scenario === "failure" ? 1 : 0);
      assert.deepEqual(out.chunks, [SAVE, osc("Orvlet · Ready"), RESTORE]);
      assert.deepEqual(shutdown.eventNames(), [], "shutdown listeners are released");
      assert.equal(
        err.chunks.join(""),
        scenario === "failure" ? "Error: fixture renderer failure\n" : "",
      );
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
