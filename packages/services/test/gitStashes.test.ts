import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import type { GitStashResult, GitStashMutationRequest } from "@orvlet/shared";
import { createGitCliRepo } from "../src/git/repo/gitCliRepo.js";
import {
  createGitCommandProvider,
  type GitCommandProvider,
} from "../src/git/providers/gitCommandProvider.js";
import { createGitStashService } from "../src/git/stashService.js";
import { parseStashes } from "../src/git/stashRepository.js";

const exec = promisify(execFile);
async function git(cwd: string, ...args: string[]) {
  return (await exec("git", args, { cwd })).stdout.trim();
}
async function fixture(run: (cwd: string) => Promise<void>) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "orvlet-stashes-test-")));
  try {
    await git(cwd, "init", "-q", "-b", "main");
    await git(cwd, "config", "user.name", "Stash Fixture");
    await git(cwd, "config", "user.email", "fixture@example.invalid");
    await git(cwd, "config", "commit.gpgsign", "false");
    await writeFile(join(cwd, "tracked.txt"), "base\n");
    await writeFile(join(cwd, ".gitignore"), "ignored.txt\n");
    await git(cwd, "add", ".");
    await git(cwd, "commit", "-qm", "Fixture base");
    await run(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
function make(commandProvider?: GitCommandProvider) {
  return createGitStashService({ repo: createGitCliRepo(), commandProvider });
}
function admission(data: GitStashResult, workspacePath: string) {
  return {
    workspacePath,
    repoRoot: data.repoRoot,
    gitDirectory: data.gitDirectory,
    repositoryId: data.repositoryId,
    fingerprint: data.fingerprint,
  };
}
async function namedStash(cwd: string, name = "Named work") {
  await writeFile(join(cwd, "tracked.txt"), `${name}\n`);
  await git(cwd, "stash", "push", "-m", name);
  return await git(cwd, "rev-parse", "refs/stash");
}
function target(data: GitStashResult, cwd: string, index = 0) {
  return {
    ...admission(data, cwd),
    index,
    commitId: data.entries[index]!.commitId,
    confirmed: true as const,
  };
}

test("named creation and preview preserve staged, unstaged, untracked and ignored distinctions", async () =>
  fixture(async (cwd) => {
    const service = make();
    await writeFile(join(cwd, "tracked.txt"), "staged\n");
    await git(cwd, "add", "tracked.txt");
    await writeFile(join(cwd, "tracked.txt"), "unstaged\n");
    await mkdir(join(cwd, "nested"));
    await writeFile(join(cwd, "nested/untracked.txt"), "untracked content\n");
    await writeFile(join(cwd, "ignored.txt"), "ignored content\n");
    const before = await service.getStashes({ workspacePath: cwd });
    const created = await service.mutateStash({
      ...admission(before, cwd),
      action: "create",
      name: "Separated work",
      includeUntracked: true,
      confirmed: true,
    });
    assert.equal(created.status, "ok");
    assert.equal(await git(cwd, "status", "--porcelain"), "");
    assert.equal(await readFile(join(cwd, "ignored.txt"), "utf8"), "ignored content\n");
    const list = await service.getStashes({ workspacePath: cwd });
    assert.match(list.entries[0]!.message, /Separated work/);
    const preview = await service.getStashPreview({
      ...admission(list, cwd),
      index: 0,
      commitId: list.entries[0]!.commitId,
    });
    assert.match(preview.sections[0]!.patch, /\+staged/);
    assert.doesNotMatch(preview.sections[0]!.patch, /unstaged/);
    assert.match(preview.sections[1]!.patch, /-staged[\s\S]*\+unstaged/);
    assert.match(preview.sections[2]!.patch, /nested\/untracked.txt[\s\S]*\+untracked content/);
    assert.equal(
      (await service.mutateStash({ ...target(list, cwd), action: "apply", restoreIndex: true }))
        .status,
      "ok",
    );
    assert.match(await git(cwd, "diff", "--cached"), /\+staged/);
    assert.match(await git(cwd, "diff"), /\+unstaged/);
    assert.equal(await readFile(join(cwd, "nested/untracked.txt"), "utf8"), "untracked content\n");
    assert.equal((await service.getStashes({ workspacePath: cwd })).entries.length, 1);
  }));

test("real repository resolution preserves Unicode, newline paths and a separate Git directory ending in space", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-stash-paths-")));
  try {
    for (const separate of [false, true]) {
      const cwd = join(root, `workspace-${String.fromCodePoint(0x96ea)}\n${separate ? "separate" : "ordinary"} `);
      const gitDirectory = separate ? join(root, ("metadata-" + String.fromCodePoint(0x96ea) + "\nseparate ")) : join(cwd, ".git");
      await mkdir(cwd);
      await git(
        cwd,
        "init",
        "-q",
        "-b",
        "main",
        ...(separate ? ["--separate-git-dir", gitDirectory] : []),
      );
      await git(cwd, "config", "user.name", "Path Fixture");
      await git(cwd, "config", "user.email", "fixture@example.invalid");
      await git(cwd, "config", "commit.gpgsign", "false");
      await writeFile(join(cwd, "tracked.txt"), "base\n");
      await git(cwd, "add", ".");
      await git(cwd, "commit", "-qm", "base");
      const service = make();
      const empty = await service.getStashes({ workspacePath: cwd });
      assert.equal(empty.repoRoot, cwd);
      assert.equal(empty.gitDirectory, gitDirectory);
      await writeFile(join(cwd, "tracked.txt"), "saved\n");
      await service.mutateStash({
        ...admission(empty, cwd),
        action: "create",
        name: "Unicode path",
        includeUntracked: false,
        confirmed: true,
      });
      const saved = await service.getStashes({ workspacePath: cwd });
      assert.equal(saved.entries.length, 1);
      const preview = await service.getStashPreview({
        ...admission(saved, cwd),
        index: 0,
        commitId: saved.entries[0]!.commitId,
      });
      assert.match(preview.sections[1]!.patch, /\+saved/);
      await service.mutateStash({ ...target(saved, cwd), action: "apply", restoreIndex: true });
      assert.equal(await readFile(join(cwd, "tracked.txt"), "utf8"), "saved\n");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("untracked opt-in and dirty checkout refusals leave files and stash entries intact", async () =>
  fixture(async (cwd) => {
    const service = make();
    await writeFile(join(cwd, "tracked.txt"), "change\n");
    await writeFile(join(cwd, "loose.txt"), "keep\n");
    await service.mutateStash({
      ...admission(await service.getStashes({ workspacePath: cwd }), cwd),
      action: "create",
      name: "Tracked only",
      includeUntracked: false,
      confirmed: true,
    });
    assert.equal(await readFile(join(cwd, "loose.txt"), "utf8"), "keep\n");
    const list = await service.getStashes({ workspacePath: cwd });
    await assert.rejects(
      service.mutateStash({ ...target(list, cwd), action: "pop", restoreIndex: true }),
      /clean checkout/,
    );
    assert.equal(await git(cwd, "rev-parse", "refs/stash"), list.entries[0]!.commitId);
    assert.equal(await readFile(join(cwd, "tracked.txt"), "utf8"), "base\n");
  }));

test("pop, drop and fresh-service recovery restoration preserve durable objects without checkout changes", async () =>
  fixture(async (cwd) => {
    const first = await namedStash(cwd, "First");
    const second = await namedStash(cwd, "Second");
    const service = make();
    let list = await service.getStashes({ workspacePath: cwd });
    assert.equal(
      (await service.mutateStash({ ...target(list, cwd), action: "drop" })).status,
      "ok",
    );
    assert.equal(await git(cwd, "rev-parse", `refs/orvlet/stash-recovery/${first}`), first);
    assert.equal(await git(cwd, "rev-parse", `refs/orvlet/stash-recovery/${second}`), second);
    assert.equal(await readFile(join(cwd, "tracked.txt"), "utf8"), "base\n");
    const reopened = make();
    await git(cwd, "reflog", "expire", "--expire=now", `refs/orvlet/stash-recovery/${second}`);
    await git(cwd, "gc", "--prune=now");
    list = await reopened.getStashes({ workspacePath: cwd });
    assert.equal(list.recoveries.length, 2);
    await reopened.mutateStash({
      ...admission(list, cwd),
      action: "restore",
      commitId: second,
      name: "Restored Second",
      confirmed: true,
    });
    list = await reopened.getStashes({ workspacePath: cwd });
    assert.equal(list.entries[0]!.message, "Restored Second");
    assert.equal(
      (await reopened.mutateStash({ ...target(list, cwd), action: "pop", restoreIndex: false }))
        .status,
      "ok",
    );
    assert.equal(await readFile(join(cwd, "tracked.txt"), "utf8"), "Second\n");
    assert.equal(await git(cwd, "diff", "--cached"), "");
    assert.equal((await reopened.getStashes({ workspacePath: cwd })).entries[0]!.commitId, first);
  }));

test("conflicted pop retains stash and recovery copy and exposes real conflicted paths", async () =>
  fixture(async (cwd) => {
    const stash = await namedStash(cwd, "Incoming");
    await writeFile(join(cwd, "tracked.txt"), "Current\n");
    await git(cwd, "add", ".");
    await git(cwd, "commit", "-qm", "Diverge");
    const service = make();
    const list = await service.getStashes({ workspacePath: cwd });
    const result = await service.mutateStash({
      ...target(list, cwd),
      action: "pop",
      restoreIndex: false,
    });
    assert.equal(result.status, "conflicts");
    assert.match(result.message, /kept/);
    assert.equal(await git(cwd, "rev-parse", "refs/stash"), stash);
    assert.equal(await git(cwd, "rev-parse", `refs/orvlet/stash-recovery/${stash}`), stash);
    const after = await service.getStashes({ workspacePath: cwd });
    assert.deepEqual(after.conflicts, ["tracked.txt"]);
    await assert.rejects(
      service.mutateStash({ ...target(after, cwd), action: "apply", restoreIndex: true }),
      /existing conflicts/,
    );
  }));

test("stale list, in-progress operation, malformed input and repository replacement refuse mutations", async () =>
  fixture(async (cwd) => {
    await namedStash(cwd);
    const service = make();
    const list = await service.getStashes({ workspacePath: cwd });
    await assert.rejects(
      service.mutateStash({
        ...target(list, cwd),
        action: "drop",
        confirmed: false,
      } as unknown as GitStashMutationRequest),
    );
    await assert.rejects(
      service.getStashPreview({ ...admission(list, cwd), index: 0, commitId: "HEAD;whoami" }),
    );
    await writeFile(join(cwd, ".git/MERGE_HEAD"), await git(cwd, "rev-parse", "HEAD"));
    await assert.rejects(
      service.mutateStash({ ...target(list, cwd), action: "drop" }),
      /current Git operation/,
    );
    await rm(join(cwd, ".git/MERGE_HEAD"));
    await namedStash(cwd, "Shifted");
    await assert.rejects(
      service.mutateStash({ ...target(list, cwd), action: "drop" }),
      /stash list changed/,
    );
    const current = await service.getStashes({ workspacePath: cwd });
    await rename(join(cwd, ".git"), join(cwd, "old-git"));
    await git(cwd, "init", "-q");
    await assert.rejects(
      service.mutateStash({ ...target(current, cwd), action: "drop" }),
      /repository changed/,
    );
  }));

test("failed recovery save and external selector shift during backup prevent removal", async () =>
  fixture(async (cwd) => {
    const stash = await namedStash(cwd);
    const actual = createGitCommandProvider();
    let mode: "fail" | "shift" = "fail";
    let changed = false;
    let drops = 0;
    const commands: GitCommandProvider = {
      ...actual,
      async run(options) {
        if (options.args.includes("drop")) drops += 1;
        if (options.args.includes("update-ref")) {
          if (mode === "fail")
            return {
              ...(await actual.run({ ...options, args: ["rev-parse", "--verify", "missing-ref"] })),
              stderr: "Fixture write failure",
            };
          if (!changed) {
            changed = true;
            await namedStash(cwd, "External shift");
          }
        }
        return await actual.run(options);
      },
    };
    const service = make(commands);
    const list = await service.getStashes({ workspacePath: cwd });
    await assert.rejects(
      service.mutateStash({ ...target(list, cwd), action: "drop" }),
      /recovery ref is missing/,
    );
    assert.equal(drops, 0);
    mode = "shift";
    await assert.rejects(
      service.mutateStash({ ...target(list, cwd), action: "drop" }),
      /stash list changed/,
    );
    assert.equal(drops, 0);
    assert.equal(await git(cwd, "rev-parse", `refs/orvlet/stash-recovery/${stash}`), stash);
    assert.equal((await service.getStashes({ workspacePath: cwd })).entries.length, 2);
  }));

test("post-admission external shift reports uncertainty and retains every observed recovery candidate", async () =>
  fixture(async (cwd) => {
    const first = await namedStash(cwd, "First");
    const second = await namedStash(cwd, "Second");
    const actual = createGitCommandProvider();
    let shifted = false;
    const commands: GitCommandProvider = {
      ...actual,
      async run(options) {
        if (options.args.includes("drop") && !shifted) {
          shifted = true;
          await git(cwd, "stash", "drop", "stash@{0}");
        }
        return await actual.run(options);
      },
    };
    const service = make(commands);
    const list = await service.getStashes({ workspacePath: cwd });
    await assert.rejects(
      service.mutateStash({ ...target(list, cwd), action: "drop" }),
      /outcome cannot be confirmed/,
    );
    assert.equal(await git(cwd, "rev-parse", `refs/orvlet/stash-recovery/${first}`), first);
    assert.equal(await git(cwd, "rev-parse", `refs/orvlet/stash-recovery/${second}`), second);
    assert.equal((await service.getStashes({ workspacePath: cwd })).entries.length, 0);
  }));

test("concurrent own mutations serialize and reject the second stale snapshot", async () =>
  fixture(async (cwd) => {
    await namedStash(cwd, "First");
    await namedStash(cwd, "Second");
    const one = make();
    const two = make();
    const list = await one.getStashes({ workspacePath: cwd });
    const results = await Promise.allSettled([
      one.mutateStash({ ...target(list, cwd), action: "drop" }),
      two.mutateStash({ ...target(list, cwd), action: "drop" }),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal((await one.getStashes({ workspacePath: cwd })).entries.length, 1);
  }));

test("configured filters and filesystem-monitor helpers are not executed by stash operations", async () =>
  fixture(async (cwd) => {
    await writeFile(join(cwd, "tracked.txt"), "changes\n");
    await git(cwd, "config", "core.fsmonitor", `touch '${join(cwd, "fsmonitor-ran")}'`);
    await git(cwd, "config", "filter.fixture.clean", `touch '${join(cwd, "filter-ran")}'`);
    await writeFile(join(cwd, ".gitattributes"), "tracked.txt filter=fixture\n");
    const service = make();
    const list = await service.getStashes({ workspacePath: cwd });
    await assert.rejects(
      service.mutateStash({
        ...admission(list, cwd),
        action: "create",
        name: "Filtered",
        includeUntracked: false,
        confirmed: true,
      }),
      /external filter helpers/,
    );
    await assert.rejects(access(join(cwd, "filter-ran")));
    await assert.rejects(access(join(cwd, "fsmonitor-ran")));
    await git(cwd, "config", "filter.set.clean", `touch '${join(cwd, "reserved-filter-ran")}'`);
    await writeFile(join(cwd, ".gitattributes"), "tracked.txt filter=set\n");
    await assert.rejects(
      service.mutateStash({
        ...admission(list, cwd),
        action: "create",
        name: "Reserved driver",
        includeUntracked: false,
        confirmed: true,
      }),
      /ambiguous reserved filter/,
    );
    await assert.rejects(access(join(cwd, "reserved-filter-ran")));
  }));

test("stash parser refuses incomplete or invalid records and bounds metadata", () => {
  assert.throws(() => parseStashes("a".repeat(40) + "\0message"), /incomplete/);
  assert.throws(() => parseStashes("bad\0message\0"));
  assert.equal(parseStashes("a".repeat(40) + "\0hello\u001b[31m\0")[0]!.message, "hello [31m");
});

test("large real preview is explicitly truncated and does not change the stash", async () =>
  fixture(async (cwd) => {
    await writeFile(join(cwd, "tracked.txt"), "preview content line\n".repeat(40_000));
    await git(cwd, "stash", "push", "-m", "Large preview");
    const service = make();
    const list = await service.getStashes({ workspacePath: cwd });
    const result = await service.getStashPreview({
      ...admission(list, cwd),
      index: 0,
      commitId: list.entries[0]!.commitId,
    });
    assert.equal(result.sections[1]!.truncated, true);
    assert.ok(result.sections[1]!.patch.length <= 512 * 1024);
    assert.equal(await git(cwd, "rev-parse", "refs/stash"), list.entries[0]!.commitId);
    assert.equal(await git(cwd, "status", "--porcelain"), "");
  }));

test("bounded list and failed read are distinct and cannot admit mutations", async () =>
  fixture(async (cwd) => {
    const id = await namedStash(cwd);
    const actual = createGitCommandProvider();
    let mode = "many";
    let mutations = 0;
    const commands: GitCommandProvider = {
      ...actual,
      async run(options) {
        if (options.args.includes("drop") || options.args.includes("update-ref")) mutations++;
        const result = await actual.run(options);
        if (options.args.includes("stash") && options.args.includes("list")) {
          if (mode === "many") return { ...result, stdout: `${id}\0Fixture entry\0`.repeat(201) };
          return { ...result, outputTruncated: true };
        }
        return result;
      },
    };
    const service = make(commands);
    const list = await service.getStashes({ workspacePath: cwd });
    assert.equal(list.entries.length, 200);
    assert.equal(list.truncated, true);
    await assert.rejects(
      service.mutateStash({ ...target(list, cwd), action: "drop" }),
      /More than 200/,
    );
    assert.equal(mutations, 0);
    mode = "output-limit";
    await assert.rejects(service.getStashes({ workspacePath: cwd }), /output exceeded/);
  }));
