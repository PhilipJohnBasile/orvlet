import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createCommandCenter } from "../src/command-center/create.ts";
import { formatSlashCommandHelp, parseSlashCommand } from "../src/command-center/slash-commands.ts";
import {
  routesToPromptCommandCenter,
  runPromptCommandCenterCommand,
} from "../src/prompt-command-center.ts";
import {
  readWorkspaceDiff,
  WORKSPACE_DIFF_MAX_BYTES,
  WORKSPACE_DIFF_TIMEOUT_MS,
} from "../src/workspace-diff.ts";
import { runGitCommand } from "../src/review/git-diff.ts";
import { isReservedOrvletSlashCommandName } from "../../bootstrap/src/slash-command-surface.ts";
const exec = promisify(execFile);
const signal = () => new AbortController().signal;

test("core help, aliases, reserved names and headless/custom routing agree", async () => {
  for (const name of ["status", "context", "diff", "mention", "model", "new"]) {
    const command = parseSlashCommand(`/${name}`)!;
    assert.equal(command.type, "known");
    assert.equal(isReservedOrvletSlashCommandName(name), true);
    assert.equal(await routesToPromptCommandCenter(command, {}), true);
    assert.match(
      formatSlashCommandHelp(name),
      new RegExp(name === "status" ? "/context" : `/${name}`),
    );
  }
  let loaded = 0;
  assert.equal(
    await routesToPromptCommandCenter(parseSlashCommand("/my-command")!, {
      isReservedSlashCommandName: () => false,
      loadCustomCommand: async () => {
        loaded++;
        return {} as never;
      },
    }),
    false,
  );
  assert.equal(loaded, 1);
  // /cd and /pwd are runtime commands (specs/core-slash-commands.md, "Working folder"): reserved,
  // documented, and submitted to the runtime like /reload instead of answered by the command center.
  for (const name of ["cd", "pwd"]) {
    const command = parseSlashCommand(`/${name}`)!;
    assert.equal(command.type, "known");
    assert.equal(isReservedOrvletSlashCommandName(name), true);
    assert.equal(await routesToPromptCommandCenter(command, {}), false);
    assert.match(formatSlashCommandHelp(name), new RegExp(`/${name}`));
  }
});

test("/cd and /pwd are sent to the task's runtime with their argument", async () => {
  const prompts: string[] = [];
  const app = {
    submitPrompt: async (text: string) => {
      prompts.push(text);
      return { response: `runtime: ${text}` };
    },
  };
  const submit = createCommandCenter({
    getApp: async () => app as never,
    resumeApp: async () => {
      throw Error("unexpected");
    },
    hasSelectableModels: () => false,
  });
  assert.equal((await submit("/pwd", { abortSignal: signal() })).response, "runtime: /pwd");
  assert.equal((await submit("/cd  packages/app ", { abortSignal: signal() })).response, "runtime: /cd packages/app");
  assert.equal((await submit("/cd", { abortSignal: signal() })).response, "runtime: /cd");
  assert.deepEqual(prompts, ["/pwd", "/cd packages/app", "/cd"]);
});

test("local commands keep attachments out of runtime, reject arguments, and need no model setup", async () => {
  let prompts = 0,
    reads = 0;
  const app = {
    readContextReportInput: async () => ({ usedTokens: 0, windowTokens: 0 }),
    submitPrompt: async () => {
      prompts++;
      return { response: "bad" };
    },
  };
  const submit = createCommandCenter({
    getApp: async () => app as never,
    resumeApp: async () => {
      throw Error("unexpected");
    },
    hasSelectableModels: () => false,
    readWorkspaceDiff: async (source) => {
      reads++;
      return `real port: ${source}`;
    },
  });
  for (const name of ["status", "context", "diff", "mention"]) {
    const result = await submit(
      { text: `/${name}`, attachments: [{ type: "image", path: "fixture.png" }] } as never,
      { abortSignal: signal() },
    );
    assert.equal(result.exitCode ?? 0, 0);
    const invalid = await submit(`/${name} unexpected`, { abortSignal: signal() });
    assert.equal(invalid.exitCode, 1);
    assert.match(invalid.response, /Usage:/u);
  }
  assert.equal(reads, 1);
  assert.equal(prompts, 0);
  assert.match((await submit("/diff staged", { abortSignal: signal() })).response, /staged/u);
});

test("Git adapter displays actual staged, unstaged, deleted, binary and untracked changes", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "orvlet-local-diff-"));
  await exec("git", ["init", "-q"], { cwd });
  await writeFile(join(cwd, "tracked.txt"), "old\n");
  await writeFile(join(cwd, "deleted.txt"), "delete me\n");
  await writeFile(join(cwd, "binary.bin"), Buffer.from([0, 1]));
  await exec("git", ["add", "."], { cwd });
  await exec(
    "git",
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "fixture",
    ],
    { cwd },
  );
  await writeFile(join(cwd, "tracked.txt"), "staged\n");
  await exec("git", ["add", "tracked.txt"], { cwd });
  await writeFile(join(cwd, "tracked.txt"), "unstaged\n\u001b]0;unsafe\u0007\n");
  await exec("git", ["rm", "deleted.txt"], { cwd });
  await writeFile(join(cwd, "binary.bin"), Buffer.from([0, 2]));
  await writeFile(join(cwd, "untracked.txt"), "not read");
  const unstaged = await readWorkspaceDiff(cwd, "unstaged", signal());
  assert.match(unstaged, /\+unstaged/u);
  assert.match(unstaged, /Binary files/u);
  assert.match(unstaged, /Untracked files \(contents not included\):\n"untracked.txt"/u);
  for (const forbidden of ["not read", "\u001b", "\u0007"])
    assert.equal(unstaged.includes(forbidden), false);
  assert.match(unstaged, /\\u001b\]0;unsafe\\u0007/u);
  const staged = await readWorkspaceDiff(cwd, "staged", signal());
  assert.match(staged, /\+staged/u);
  assert.match(staged, /deleted file mode/u);
  assert.doesNotMatch(staged, /untracked.txt/u);
  const noGit = join(cwd, "outside");
  await mkdir(noGit);
  const fail = await readWorkspaceDiff(noGit, "unstaged", signal(), async () => ({
    code: 1,
    stdout: "partial secret",
  })).catch(String);
  assert.match(fail, /No partial patch is shown/u);
  assert.doesNotMatch(fail, /partial secret/u);
});

test("Git port bounds, overflow and cancellation fail closed", async () => {
  const controller = new AbortController();
  await assert.rejects(
    readWorkspaceDiff("/unused", "staged", controller.signal, async (_args, _cwd, options) => {
      assert.equal(options?.maxBuffer, WORKSPACE_DIFF_MAX_BYTES);
      assert.equal(options?.timeout, WORKSPACE_DIFF_TIMEOUT_MS);
      controller.abort();
      return { code: 0, stdout: "must not display" };
    }),
    /abort/iu,
  );
  const cwd = await mkdtemp(join(tmpdir(), "orvlet-local-diff-limit-"));
  await exec("git", ["init", "-q"], { cwd });
  await writeFile(join(cwd, "large.txt"), "x".repeat(WORKSPACE_DIFF_MAX_BYTES + 1));
  await exec("git", ["add", "."], { cwd });
  await assert.rejects(readWorkspaceDiff(cwd, "staged", signal()), /No partial patch/u);
  // Hardened Git (specs/git-hardening.md) never has an open standard input: a command that reads it
  // gets end of file at once instead of waiting.
  const startedAt = Date.now();
  const noInput = await runGitCommand(["hash-object", "--stdin"], cwd, { timeout: 2_000 });
  assert.equal(noInput.code, 0);
  assert.equal(noInput.stdout.trim(), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391", "the empty blob: no input was read");
  assert.ok(Date.now() - startedAt < 1_000, "Git did not wait for input");
  const cancelled = new AbortController();
  cancelled.abort();
  const result = await runGitCommand(["status"], cwd, { signal: cancelled.signal });
  assert.notEqual(result.code, 0);
});

test("headless reports use exit codes and never submit to a provider", async () => {
  let output = "",
    prompts = 0;
  const app = {
    sessionId: "fixture",
    getMode: () => "build",
    readContextReportInput: async () => ({ usedTokens: 0, windowTokens: 0 }),
    submitPrompt: async () => {
      prompts++;
    },
  };
  const ctx = {
    stdout: {
      write: (value: string) => {
        output += value;
      },
    },
    stderr: {
      write: (value: string) => {
        output += value;
      },
    },
  };
  for (const [prompt, expected] of [
    ["/status", 0],
    ["/mention", 0],
    ["/mention invalid", 1],
    ["/diff invalid", 1],
  ] as const) {
    output = "";
    const code = await runPromptCommandCenterCommand(
      ctx as never,
      {} as never,
      app as never,
      prompt,
      undefined,
      undefined,
      signal(),
      {},
    );
    assert.equal(code, expected, output);
    if (prompt === "/mention") assert.match(output, /Headless commands cannot open a picker/u);
  }
  assert.equal(prompts, 0);
});

test("headless new persists one fresh session and model uses its existing port", async () => {
  let persisted = 0,
    prompts = 0,
    output = "";
  const app = {
    sessionId: "actual-new-id",
    getMode: () => "build",
    runtime: {
      ensureSessionPersistedForExternalActivity: async (label: string) => {
        assert.equal(label, "New task");
        persisted++;
      },
    },
    submitPrompt: async () => {
      prompts++;
    },
  };
  const ctx = {
    stdout: {
      write: (text: string) => {
        output += text;
      },
    },
    stderr: {
      write: (text: string) => {
        output += text;
      },
    },
  };
  assert.equal(
    await runPromptCommandCenterCommand(
      ctx as never,
      {} as never,
      app as never,
      "/new",
      undefined,
      undefined,
      signal(),
      {},
    ),
    0,
  );
  assert.equal(persisted, 1);
  assert.match(output, /actual-new-id/u);
  assert.equal(
    await runPromptCommandCenterCommand(
      ctx as never,
      {} as never,
      app as never,
      "/new invalid",
      undefined,
      undefined,
      signal(),
      {},
    ),
    1,
  );
  assert.equal(persisted, 1);
  assert.equal(
    await runPromptCommandCenterCommand(
      ctx as never,
      {} as never,
      app as never,
      "/model",
      undefined,
      undefined,
      signal(),
      {},
    ),
    1,
  );
  assert.equal(prompts, 0);
});

test("new with resume or continue refuses before creating any app", async () => {
  const { runPrompt } = await import("../src/prompt-command.ts");
  let created = 0,
    error = "";
  const ctx = {
    stdout: { write: () => {} },
    stderr: {
      write: (value: string) => {
        error += value;
      },
    },
  };
  for (const resume of [
    { continueSession: true },
    { continueSession: false, resumeSessionId: "old-id" },
  ]) {
    assert.equal(
      await runPrompt(
        ctx as never,
        "/new",
        [],
        {} as never,
        {
          createOrvletApp: async () => {
            created++;
            throw Error("must not create");
          },
        },
        "fixture",
        undefined,
        resume,
      ),
      1,
    );
  }
  assert.equal(created, 0);
  assert.match(error, /omit --resume and --continue/u);
});
