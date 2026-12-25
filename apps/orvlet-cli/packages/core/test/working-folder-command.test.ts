// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/working-folder-command.test.ts
// `/cd` and `/pwd` (specs/core-slash-commands.md, "Working folder"): parsing, resolution against the
// current working folder, the project boundary (links included), additional project folders and
// refusals that change nothing. Real folders in a temporary directory.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  announceWorkingFolderAfterResume,
  parseWorkingFolderCommand,
  runWorkingFolderCommand,
} from "../src/runtime/methods/working-folder.ts";
import { MessageHistoryImpl } from "../src/agent/message-history.ts";

test("the parser accepts /pwd alone and /cd with an optional folder", () => {
  assert.deepEqual(parseWorkingFolderCommand(" /pwd "), { kind: "pwd" });
  assert.equal(parseWorkingFolderCommand("/pwd now"), null);
  assert.deepEqual(parseWorkingFolderCommand("/cd"), { kind: "cd" });
  assert.deepEqual(parseWorkingFolderCommand("/cd  src/app "), { kind: "cd", target: "src/app" });
  assert.deepEqual(parseWorkingFolderCommand('/cd "my folder"'), { kind: "cd", target: "my folder" });
  assert.equal(parseWorkingFolderCommand("/cdx"), null);
  assert.equal(parseWorkingFolderCommand("please /cd src"), null);
});

async function fixture() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-working-folder-")));
  const root = join(base, "project");
  const extra = join(base, "shared");
  const outside = join(base, "outside");
  await mkdir(join(root, "src", "app"), { recursive: true });
  await mkdir(extra, { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(root, "README.md"), "x");
  await symlink(outside, join(root, "escape"));
  const runtime = {
    workingDirectory: root,
    workspaceRoot: root,
    config: {},
    executionPort: {
      resolveProjectFolders: async () => ({ folders: [extra], ignored: [] }),
    },
    setWorkingDirectory(cwd: string) {
      runtime.workingDirectory = cwd;
    },
  };
  return { base, root, extra, outside, runtime, cleanup: () => rm(base, { recursive: true, force: true }) };
}

test("/cd resolves against the current folder and stays inside the project", async () => {
  const { base, root, extra, outside, runtime, cleanup } = await fixture();
  try {
    const run = (target?: string) =>
      runWorkingFolderCommand(runtime as never, target === undefined ? { kind: "cd" } : { kind: "cd", target }, {
        homeDir: base,
      });
    assert.equal((await run("src")).workingDirectory, join(root, "src"));
    assert.equal((await run("app")).workingDirectory, join(root, "src", "app"), "relative to the current folder");
    assert.equal(runtime.workingDirectory, join(root, "src", "app"));
    assert.equal((await run("~/shared")).workingDirectory, extra, "~ and an additional project folder");
    const back = await run();
    assert.equal(back.workingDirectory, root, "/cd alone returns to the project folder");
    assert.equal(back.summary, `Working folder: ${root}`);

    for (const [target, reason] of [
      [outside, /is outside this project/u],
      [join(root, "escape"), /leads outside this project through a link/u],
      ["../README.md", /is not a folder/u],
      ["missing", /does not exist/u],
    ] as const) {
      await run(join(root, "src"));
      const refused = await run(target);
      assert.equal(refused.ok, false, target);
      assert.match(refused.summary, reason);
      assert.match(refused.summary, /The working folder stays .*project\/src\./u);
      assert.equal(runtime.workingDirectory, join(root, "src"), `${target} changed nothing`);
    }

    const pwd = await runWorkingFolderCommand(runtime as never, { kind: "pwd" });
    assert.equal(pwd.summary, `Working folder: ${join(root, "src")}\nProject folder: ${root}\nAdditional project folders: ${extra}`);
  } finally {
    await cleanup();
  }
});

test("after a resume the model is told the working folder is the project folder again", () => {
  const history = new MessageHistoryImpl();
  const runtime = { messageHistory: history, workingDirectory: "/repo" };
  announceWorkingFolderAfterResume(runtime as never);
  assert.equal(history.borrowReadOnlyRuntimeEntries().length, 0, "nothing to say without an earlier /cd");
  history.addAttachment("working_folder_change", "The user changed this task's working folder with /cd. It is now /repo/app (project folder: /repo). …");
  announceWorkingFolderAfterResume(runtime as never);
  announceWorkingFolderAfterResume(runtime as never);
  const notes = history.borrowReadOnlyRuntimeEntries().filter((entry) => entry.kind === "attachment");
  assert.equal(notes.length, 2, "one reset note, added once");
  assert.match((notes[1] as { content: string }).content, /working folder is \/repo again/u);
});
