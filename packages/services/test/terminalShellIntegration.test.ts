// specs/terminal-workbench.md, "Shell integration": real zsh and bash in node-pty through the
// terminal service. Every shell runs with a scratch HOME, ZDOTDIR and HISTFILE, so the user's own
// dotfiles and shell history are never read or written.
// Run under the process-count watchdog:
//   pnpm exec tsx --test packages/services/test/terminalShellIntegration.test.ts
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { parseShellIntegrationMark } from "@orvlet/shared/terminal-shell-integration";
import { createTerminalService } from "../src/terminal/terminalService.js";
import type { ISettingService } from "../src/setting/setting.js";

const SCRATCH = mkdtempSync(join(tmpdir(), "orvlet-shell-integration-"));
const HOME = join(SCRATCH, "home");
process.env.HOME = HOME;
process.env.ZDOTDIR = HOME;
process.env.HISTFILE = join(HOME, ".zsh_history");
process.env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const INTEGRATION_DIR = join(SCRATCH, "integration");

after(() => {
  rmSync(SCRATCH, { recursive: true, force: true });
});

function settings(values: Record<string, unknown> = {}): ISettingService {
  return { get: async () => values } as unknown as ISettingService;
}

type Mark = NonNullable<ReturnType<typeof parseShellIntegrationMark>>;

/** Marks in the order the shell printed them, with the plain text between them. */
function readMarks(output: string): Mark[] {
  const marks: Mark[] = [];
  const pattern = /\u001b\](133|633);([^\u0007]*)\u0007/g;
  for (const match of output.matchAll(pattern)) {
    const mark = parseShellIntegrationMark(Number(match[1]) as 133 | 633, match[2] ?? "");
    if (mark) marks.push(mark);
  }
  return marks;
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${label}`);
}

/** Prompts drawn completely: counted at the prompt-end mark, so no mark of a prompt arrives later. */
function countPrompts(output: string): number {
  return output.split("\u001b]133;B;").length - 1;
}

async function startShell(shell: string, values: Record<string, unknown> = {}) {
  process.env.SHELL = shell;
  const service = createTerminalService({ settingService: settings(values), shellIntegrationDir: INTEGRATION_DIR });
  const created = await service.create({ cols: 120, rows: 30, cwd: HOME });
  let output = "";
  service.onDynamicData(created.id)((data) => {
    output += data;
  });
  const run = async (line: string) => {
    const prompts = countPrompts(output);
    await service.write({ id: created.id, data: `${line}\r` });
    await waitFor(() => countPrompts(output) > prompts, `prompt after ${line}`);
  };
  return { service, created, output: () => output, run };
}

await mkdir(HOME, { recursive: true });
await writeFile(join(HOME, ".zshrc"), "PS1='%# '\nexport ORVLET_TEST_USER_RC=zshrc\n");
await writeFile(join(HOME, ".zshenv"), "export ORVLET_TEST_USER_ENV=zshenv\n");
await writeFile(join(HOME, ".bashrc"), "PS1='$ '\nexport ORVLET_TEST_USER_RC=bashrc\n");

test("zsh prints command marks around a successful and a failing command", async () => {
  const { service, created, output, run } = await startShell("/bin/zsh");
  try {
    assert.equal(created.shellIntegration?.shell, "zsh");
    assert.match(created.shellIntegration?.nonce ?? "", /^[0-9a-f]{32}$/);
    await waitFor(() => countPrompts(output()) >= 1, "first prompt");
    const start = output().length;
    await run("echo hello");
    await run("false");
    const marks = readMarks(output().slice(start));
    const kinds = marks.map((mark) => mark.kind);
    assert.deepEqual(kinds, [
      "commandLine", "commandStart", "commandFinished", "cwd", "promptStart", "promptEnd",
      "commandLine", "commandStart", "commandFinished", "cwd", "promptStart", "promptEnd",
    ]);
    assert.deepEqual(marks[0], { kind: "commandLine", commandLine: "echo hello", nonce: created.shellIntegration?.nonce });
    assert.deepEqual(marks[2], { kind: "commandFinished", exitCode: 0, nonce: created.shellIntegration?.nonce });
    assert.deepEqual(marks[3], { kind: "cwd", cwd: HOME, nonce: created.shellIntegration?.nonce });
    // Every mark carries the terminal's nonce.
    assert.ok(marks.every((mark) => mark.nonce === created.shellIntegration?.nonce));
    assert.deepEqual(marks[8], { kind: "commandFinished", exitCode: 1, nonce: created.shellIntegration?.nonce });
    const text = output().slice(start);
    const commandStart = text.indexOf("\u001b]133;C\u0007");
    assert.ok(text.indexOf("hello\r\n", commandStart) > commandStart, "output follows the command start");
  } finally {
    service.disposeAll();
  }
});

test("zsh escapes command lines and folders, keeps the user's startup files and history", async () => {
  const odd = join(HOME, "a;b\\c");
  await mkdir(odd, { recursive: true });
  const { service, created, output, run } = await startShell("/bin/zsh");
  try {
    await waitFor(() => countPrompts(output()) >= 1, "first prompt");
    let start = output().length;
    await run("cd 'a;b\\c'");
    let marks = readMarks(output().slice(start));
    assert.equal(marks.find((mark) => mark.kind === "commandLine")?.kind, "commandLine");
    assert.deepEqual(
      (marks.find((mark) => mark.kind === "commandLine") as { commandLine: string }).commandLine,
      "cd 'a;b\\c'",
    );
    assert.ok(/633;E;cd 'a\\x3bb\\\\c'/.test(output().slice(start)), "the raw mark is escaped");
    assert.deepEqual(marks.find((mark) => mark.kind === "cwd"), { kind: "cwd", cwd: odd, nonce: created.shellIntegration?.nonce });
    start = output().length;
    await run("print -r -- \"rc=$ORVLET_TEST_USER_RC env=$ORVLET_TEST_USER_ENV hist=$HISTFILE zd=${ZDOTDIR-unset} nonce=${ORVLET_SHELL_INTEGRATION_NONCE-none}\"");
    const text = output().slice(start);
    assert.match(text, /rc=zshrc env=zshenv/);
    assert.ok(text.includes(`hist=${join(HOME, ".zsh_history")}`), text);
    assert.ok(text.includes(`zd=${HOME}`), "the user's ZDOTDIR is restored");
    assert.ok(text.includes("nonce=none"), "programs do not inherit the nonce");
    marks = readMarks(text);
    assert.equal(marks.filter((mark) => mark.kind === "promptStart").length, 1);
    await service.write({ id: created.id, data: "exit 0\r" });
  } finally {
    service.disposeAll();
  }
  assert.equal(existsSync(join(INTEGRATION_DIR, "zsh", ".zsh_history")), false);
  assert.deepEqual(readdirSync(join(INTEGRATION_DIR, "zsh")).sort(), [".zlogin", ".zprofile", ".zshenv", ".zshrc"]);
  assert.equal(statSync(INTEGRATION_DIR).mode & 0o777, 0o700);
  assert.equal(statSync(join(INTEGRATION_DIR, "zsh", ".zshrc")).mode & 0o777, 0o600);
});

test("bash prints the same marks", async () => {
  const { service, created, output, run } = await startShell("/bin/bash");
  try {
    assert.equal(created.shellIntegration?.shell, "bash");
    await waitFor(() => countPrompts(output()) >= 1, "first prompt");
    const start = output().length;
    await run("echo 'x;y' | cat");
    await run("(exit 3)");
    await run("echo rc=$ORVLET_TEST_USER_RC");
    const marks = readMarks(output().slice(start));
    const lines = marks.filter((mark) => mark.kind === "commandLine");
    assert.deepEqual(
      lines.map((mark) => (mark as { commandLine: string }).commandLine),
      ["echo 'x;y' | cat", "(exit 3)", "echo rc=$ORVLET_TEST_USER_RC"],
    );
    assert.ok(lines.every((mark) => (mark as { nonce: string }).nonce === created.shellIntegration?.nonce));
    const finished = marks.filter((mark) => mark.kind === "commandFinished");
    assert.deepEqual(finished.map((mark) => (mark as { exitCode: number }).exitCode), [0, 3, 0]);
    assert.match(output().slice(start), /rc=bashrc/);
  } finally {
    service.disposeAll();
  }
});

test("the setting off starts shells without integration", async () => {
  const { service, created, output } = await startShell("/bin/zsh", { terminalShellIntegration: false });
  try {
    assert.equal(created.shellIntegration, undefined);
    await service.write({ id: created.id, data: "echo plain-$((40+2))\r" });
    await waitFor(() => output().includes("plain-42"), "plain output");
    assert.equal(readMarks(output()).length, 0);
  } finally {
    service.disposeAll();
  }
});

/** Starts a shell after writing the given files into the scratch home; restores them afterwards. */
async function withUserFiles(files: Record<string, string>, run: () => Promise<void>): Promise<void> {
  const previous = new Map<string, string | null>();
  for (const [name, content] of Object.entries(files)) {
    const path = join(HOME, name);
    previous.set(path, existsSync(path) ? readFileSync(path, "utf8") : null);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  try {
    await run();
  } finally {
    for (const [path, content] of previous) {
      if (content === null) rmSync(path, { force: true });
      else await writeFile(path, content);
    }
  }
}

test("bash: the user's PROMPT_COMMAND still sees the command's exit status", async () => {
  await withUserFiles({ ".bashrc": "PS1='$ '\nPROMPT_COMMAND='echo \"pc=$?\"'\n" }, async () => {
    const { service, output, run } = await startShell("/bin/bash");
    try {
      await waitFor(() => countPrompts(output()) >= 1, "first prompt");
      const start = output().length;
      await run("(exit 7)");
      const text = output().slice(start);
      assert.match(text, /pc=7/);
      const finished = readMarks(text).find((mark) => mark.kind === "commandFinished") as { exitCode: number };
      assert.equal(finished.exitCode, 7);
    } finally {
      service.disposeAll();
    }
  });
});

test("zsh: the user's own precmd hook still sees the command's exit status", async () => {
  await withUserFiles({ ".zshrc": "PS1='%# '\nmy_precmd() { print -r -- \"pc=$?\" }\nprecmd_functions+=(my_precmd)\n" }, async () => {
    const { service, output, run } = await startShell("/bin/zsh");
    try {
      await waitFor(() => countPrompts(output()) >= 1, "first prompt");
      const start = output().length;
      await run("(exit 5)");
      assert.match(output().slice(start), /pc=5/);
    } finally {
      service.disposeAll();
    }
  });
});

test("bash: a command history did not record gets no command-line mark", async () => {
  await withUserFiles({ ".bashrc": "PS1='$ '\nHISTCONTROL=ignorespace\n" }, async () => {
    const { service, output, run } = await startShell("/bin/bash");
    try {
      await waitFor(() => countPrompts(output()) >= 1, "first prompt");
      let start = output().length;
      await run("echo recorded-1");
      assert.deepEqual(
        readMarks(output().slice(start))
          .filter((mark) => mark.kind === "commandLine")
          .map((mark) => (mark as { commandLine: string }).commandLine),
        ["echo recorded-1"],
      );
      start = output().length;
      await run(" echo not-recorded");
      let marks = readMarks(output().slice(start));
      assert.equal(marks.filter((mark) => mark.kind === "commandLine").length, 0, "no line from an ignored command");
      assert.equal(marks.filter((mark) => mark.kind === "commandStart").length, 1);
      await run("set +o history");
      start = output().length;
      await run("echo history-off");
      marks = readMarks(output().slice(start));
      assert.equal(marks.filter((mark) => mark.kind === "commandLine").length, 0, "no line while history is off");
    } finally {
      service.disposeAll();
    }
  });
});

test("zsh: a ZDOTDIR set in the user's .zshenv stays set", async () => {
  const other = join(HOME, "zconf");
  await withUserFiles({ ".zshenv": `export ZDOTDIR=${other}\n`, "zconf/.zshrc": "PS1='%# '\nexport FROM_ZCONF=yes\n" }, async () => {
    const { service, output, run } = await startShell("/bin/zsh");
    try {
      await waitFor(() => countPrompts(output()) >= 1, "first prompt");
      const start = output().length;
      await run('print -r -- "zd=$ZDOTDIR rc=$FROM_ZCONF hist=$HISTFILE"');
      const text = output().slice(start);
      assert.ok(text.includes(`zd=${other} rc=yes`), text);
      assert.ok(text.includes(`hist=${join(other, ".zsh_history")}`), text);
    } finally {
      service.disposeAll();
    }
  });
});


test("zsh and bash with nounset in the user's rc files keep working and do not leak the nonce", async () => {
  for (const [shell, files] of [
    ["/bin/zsh", { ".zshrc": "setopt nounset\nPS1='%# '\n" }],
    ["/bin/bash", { ".bashrc": "set -u\nPS1='$ '\n" }],
  ] as const) {
    await withUserFiles(files, async () => {
      const { service, created, output, run } = await startShell(shell);
      try {
        await waitFor(() => countPrompts(output()) >= 1, `${shell} first prompt`);
        const start = output().length;
        await run("env | grep -c -E '^ORVLET_(SHELL_INTEGRATION|USER_ZDOTDIR)' || true");
        await run("false");
        const text = output().slice(start);
        assert.ok(/133;C;[0-9a-f]+.0\r\n/.test(text), `${shell}: no integration variable in the environment\n${text}`);
        assert.ok(!/parameter not set|unbound variable/.test(output()), `${shell}: ${output()}`);
        const finished = readMarks(text).filter((mark) => mark.kind === "commandFinished");
        assert.deepEqual(finished.map((mark) => (mark as { exitCode: number }).exitCode), [0, 1]);
        assert.ok(finished.every((mark) => mark.nonce === created.shellIntegration?.nonce));
      } finally {
        service.disposeAll();
      }
    });
  }
});

test("the end mark comes before the output of the user's prompt hooks", async () => {
  for (const [shell, files] of [
    ["/bin/zsh", { ".zshrc": "PS1='%# '\nmy_precmd() { print -r -- \"hook-output\" }\nprecmd_functions+=(my_precmd)\n" }],
    ["/bin/bash", { ".bashrc": "PS1='$ '\nPROMPT_COMMAND='echo hook-output'\n" }],
  ] as const) {
    await withUserFiles(files, async () => {
      const { service, output, run } = await startShell(shell);
      try {
        await waitFor(() => countPrompts(output()) >= 1, `${shell} first prompt`);
        const start = output().length;
        await run("echo body");
        const text = output().slice(start);
        const end = text.indexOf("\u001b]133;D;");
        assert.ok(end >= 0 && end < text.indexOf("hook-output"), `${shell}: ${JSON.stringify(text)}`);
      } finally {
        service.disposeAll();
      }
    });
  }
});

test("bash: an array PROMPT_COMMAND is kept (as a string before bash 5.1)", async () => {
  await withUserFiles({ ".bashrc": "PS1='$ '\nPROMPT_COMMAND=('echo \"pc=$?\"')\n" }, async () => {
    const { service, output, run } = await startShell("/bin/bash");
    try {
      await waitFor(() => countPrompts(output()) >= 1, "first prompt");
      const start = output().length;
      await run("(exit 4)");
      const text = output().slice(start);
      assert.match(text, /pc=4/);
      assert.equal(readMarks(text).filter((mark) => mark.kind === "promptStart").length, 1);
    } finally {
      service.disposeAll();
    }
  });
});
