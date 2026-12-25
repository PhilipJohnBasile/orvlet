// specs/cloud-runner-sessions.md, "Changes and apply" (row 943): the runner's changes are the diff
// from the snapshot it received to the result it sent back, and `apply` writes exactly that diff into
// the working tree of the project (no index, no commit). No SSH: the result commit is made here the
// way the runner makes it (a commit on the snapshot), then recorded as `fetch` records it. The last
// test checks that a task window's read-only lease refuses the desktop's runner task methods.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  RunnerTaskError,
  applyRunnerTask,
  diffRunnerTask,
  findRunnerTask,
  listRunnerTasks,
  readRecords,
  runnerTaskRepositoryRoot,
  saveRecord,
  snapshotWorkingTree,
  withRunnerTaskOperationLock,
  type RunnerTaskHost,
  type RunnerTaskRecord,
} from "../packages/shared/src/node/runner-tasks/index.ts";

const scratch: string[] = [];
after(async () => {
  for (const folder of scratch) await rm(folder, { recursive: true, force: true });
});

const IDENTITY = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };

function git(cwd: string, args: string[], env: Record<string, string> = {}, input?: Buffer | string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", input, env: { ...process.env, ...IDENTITY, ...env } });
}

let counter = 0;
function nextId(): string {
  counter += 1;
  return `r-${counter.toString(16).padStart(12, "0")}`;
}

interface Fixture {
  host: RunnerTaskHost;
  root: string;
  records: string;
}

async function fixture(): Promise<Fixture> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row943-")));
  scratch.push(base);
  const home = join(base, "home");
  const root = join(base, "project");
  await mkdir(home, { recursive: true });
  await mkdir(root, { recursive: true });
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "t@example.com"]);
  git(root, ["config", "user.name", "T"]);
  await writeFile(join(root, "README.md"), "# Title\n\nFirst line.\n");
  await writeFile(join(root, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]));
  git(root, ["add", "README.md", "latin1.txt"]);
  git(root, ["commit", "-q", "-m", "first"]);
  return { host: { env: { ...process.env, HOME: home } }, root, records: join(home, ".orvlet", "cli", "runner-tasks.json") };
}

/** A result commit on the snapshot: the runner's files written over the snapshot's tree. */
function runnerResult(root: string, id: string, snapshot: string, files: Record<string, Buffer | string | null>): string {
  const index = join(root, ".git", `runner-index-${id}`);
  const env = { GIT_INDEX_FILE: index };
  git(root, ["read-tree", snapshot], env);
  for (const [path, content] of Object.entries(files)) {
    if (content === null) {
      git(root, ["rm", "-q", "--cached", "--", path], env);
      continue;
    }
    const blob = git(root, ["hash-object", "-w", "--stdin"], {}, typeof content === "string" ? Buffer.from(content) : content).trim();
    git(root, ["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`], env);
  }
  const tree = git(root, ["write-tree"], env).trim();
  return git(root, ["commit-tree", tree, "-p", snapshot, "-m", "runner work"]).trim();
}

/** Starts a task's record as `run` does and records a fetched result as `fetch` does. */
async function fetchedTask(
  f: Fixture,
  files: Record<string, Buffer | string | null>,
  options: { recordResult?: boolean; fetched?: boolean } = {},
): Promise<RunnerTaskRecord> {
  const id = nextId();
  const snapshot = await snapshotWorkingTree({ cwd: f.root, env: f.host.env, ref: `refs/orvlet/runner/${id}`, message: `snapshot ${id}` });
  const result = runnerResult(f.root, id, snapshot.commit, files);
  git(f.root, ["update-ref", `refs/orvlet/result/${id}`, result]);
  const record: RunnerTaskRecord = {
    id,
    environment: "build",
    runnerIdentity: "ssh://runner/~/runners/app",
    remotePath: `~/runners/app/.orvlet/runner-tasks/${id}`,
    localRoot: snapshot.root,
    snapshotRef: `refs/orvlet/runner/${id}`,
    snapshotCommit: snapshot.commit,
    baseCommit: snapshot.baseCommit,
    snapshotHistory: false,
    ...(snapshot.leftOut.length > 0 ? { leftOut: snapshot.leftOut } : {}),
    mode: "edit",
    startedAt: "2026-10-09T05:00:00.000Z",
    ...(options.fetched === false ? {} : { fetchedBranch: `orvlet/runner-${id}` }),
    ...(options.fetched === false || options.recordResult === false ? {} : { resultCommit: result }),
  };
  await saveRecord(f.records, record);
  return record;
}

function userState(root: string) {
  return {
    head: git(root, ["rev-parse", "HEAD"]).trim(),
    branch: git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
    index: git(root, ["ls-files", "--stage"]),
  };
}

test("diff holds only the runner's changes; apply writes them into the working tree only", async () => {
  const f = await fixture();
  // Uncommitted local work and a secret file: both travel in (or stay out of) the snapshot.
  await writeFile(join(f.root, "README.md"), "# Title\n\nFirst line.\nChanged locally.\n");
  await writeFile(join(f.root, ".env"), "API_TOKEN=do-not-send\n");
  const record = await fetchedTask(f, { "runner-output.txt": "made on the runner\n", "latin1.txt": Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x21, 0x0a]) });
  assert.deepEqual(record.leftOut, [".env"]);

  const changes = await diffRunnerTask(f.host, record);
  assert.deepEqual(
    changes.files.map((file) => file.path).sort(),
    ["latin1.txt", "runner-output.txt"],
  );
  assert.match(changes.patch, /\+made on the runner/u);
  assert.doesNotMatch(changes.patch, /Changed locally|README|\.env|API_TOKEN/u);
  assert.equal(changes.truncated, false);
  assert.match(changes.stat, /2 files changed/u);

  const before = userState(f.root);
  const applied = await applyRunnerTask(f.host, record);
  assert.equal(applied.changed, true);
  assert.equal(applied.files.length, 2);
  assert.equal(await readFile(join(f.root, "runner-output.txt"), "utf8"), "made on the runner\n");
  // A text file that is not UTF-8 arrives byte for byte.
  assert.deepEqual([...(await readFile(join(f.root, "latin1.txt")))], [0x63, 0x61, 0x66, 0xe9, 0x21, 0x0a]);
  // Local uncommitted work and the secret file are untouched; nothing staged or committed.
  assert.equal(await readFile(join(f.root, "README.md"), "utf8"), "# Title\n\nFirst line.\nChanged locally.\n");
  assert.equal(await readFile(join(f.root, ".env"), "utf8"), "API_TOKEN=do-not-send\n");
  assert.deepEqual(userState(f.root), before);
  assert.match(git(f.root, ["status", "--porcelain"]), /^\?\? runner-output\.txt$/mu);
  const stored = await findRunnerTask(f.host, record.id);
  assert.match(String(stored.appliedAt), /^\d{4}-\d\d-\d\dT/u);

  // A second apply finds the changes already there and changes nothing.
  await assert.rejects(applyRunnerTask(f.host, stored), (error: unknown) => {
    assert.ok(error instanceof RunnerTaskError);
    assert.equal(error.message, "The runner's changes are already in your files.");
    return true;
  });
  assert.deepEqual(userState(f.root), before);
});

test("a conflicting local edit refuses the apply and changes nothing", async () => {
  const f = await fixture();
  const record = await fetchedTask(f, { "README.md": "# Title\n\nRunner line.\n", "new.txt": "new\n" });
  await writeFile(join(f.root, "README.md"), "# Title\n\nMy own line.\n");
  const before = userState(f.root);
  await assert.rejects(applyRunnerTask(f.host, record), (error: unknown) => {
    assert.ok(error instanceof RunnerTaskError);
    assert.match(error.message, /^The runner's changes do not apply to your files: .*README\.md.*\. Nothing was changed\. Review the branch orvlet\/runner-r-[0-9a-f]{12} and merge what you need\.$/u);
    return true;
  });
  assert.equal(await readFile(join(f.root, "README.md"), "utf8"), "# Title\n\nMy own line.\n");
  assert.equal(existsSync(join(f.root, "new.txt")), false, "all or nothing: the other file is not written either");
  assert.deepEqual(userState(f.root), before);
  assert.equal((await findRunnerTask(f.host, record.id)).appliedAt, undefined);
});

test("an unfetched task, a legacy record and missing commits are refused or resolved as the spec says", async () => {
  const f = await fixture();
  const unfetched = await fetchedTask(f, { "a.txt": "a\n" }, { fetched: false });
  await assert.rejects(diffRunnerTask(f.host, unfetched), new RegExp(`^RunnerTaskError: ${unfetched.id} has not been fetched yet\\. Fetch it first: orvlet env fetch ${unfetched.id}$`, "u"));
  await assert.rejects(applyRunnerTask(f.host, unfetched), /has not been fetched yet/u);

  // Fetched before `resultCommit` existed: the result ref still names the result.
  const legacy = await fetchedTask(f, { "legacy.txt": "legacy\n" }, { recordResult: false });
  assert.equal(legacy.resultCommit, undefined);
  assert.deepEqual((await diffRunnerTask(f.host, legacy)).files.map((file) => file.path), ["legacy.txt"]);
  git(f.root, ["update-ref", "-d", `refs/orvlet/result/${legacy.id}`]);
  await assert.rejects(diffRunnerTask(f.host, legacy), new RegExp(`^RunnerTaskError: Fetch ${legacy.id} again to record its result: orvlet env fetch ${legacy.id}$`, "u"));

  const gone = await fetchedTask(f, { "gone.txt": "gone\n" });
  await assert.rejects(
    diffRunnerTask(f.host, { ...gone, resultCommit: "0123456789abcdef0123456789abcdef01234567" }),
    new RegExp(`The snapshot or the result of ${gone.id} is no longer in .*\\. Fetch it again\\.`, "u"),
  );

  const empty = await fetchedTask(f, {});
  const none = await diffRunnerTask(f.host, empty);
  assert.deepEqual(none.files, []);
  assert.equal(none.patch, "");
  const nothing = await applyRunnerTask(f.host, empty);
  assert.equal(nothing.changed, false);

  // The project scope the desktop compares against.
  assert.equal(await runnerTaskRepositoryRoot(f.host, join(f.root)), f.root);
  assert.equal(await runnerTaskRepositoryRoot(f.host, join(f.root, "..")), null);
});

test("a repository's filter, textconv and external diff programs do not run during diff or apply", async () => {
  const f = await fixture();
  const marker = join(f.root, "..", "marker");
  const program = join(f.root, "..", "program.sh");
  await writeFile(program, `#!/bin/sh\necho ran >> ${marker}\ncat\n`, { mode: 0o755 });
  git(f.root, ["config", "filter.mark.clean", program]);
  git(f.root, ["config", "filter.mark.smudge", program]);
  git(f.root, ["config", "diff.mark.textconv", program]);
  git(f.root, ["config", "diff.mark.command", program]);
  git(f.root, ["config", "diff.external", program]);
  git(f.root, ["config", "core.fsmonitor", program]);
  await writeFile(join(f.root, ".gitattributes"), "*.txt filter=mark diff=mark\n");
  const record = await fetchedTask(f, { "driven.txt": "through a driver\n" });
  // Plain Git runs the repository's program (the marker proves the probe works) ...
  git(f.root, ["status", "--porcelain"]);
  assert.equal(existsSync(marker), true, "plain git status runs the configured fsmonitor program");
  await rm(marker, { force: true });
  // ... the runner task's diff and apply run none.
  const changes = await diffRunnerTask(f.host, record);
  assert.deepEqual(changes.files.map((file) => file.path), ["driven.txt"]);
  const applied = await applyRunnerTask(f.host, record);
  assert.equal(applied.changed, true);
  assert.equal(await readFile(join(f.root, "driven.txt"), "utf8"), "through a driver\n");
  assert.equal(existsSync(marker), false, "no repository program ran");
});

test("the records file keeps concurrent writers' records and lists by project root", async () => {
  const f = await fixture();
  const first = await fetchedTask(f, { "one.txt": "1\n" });
  const others = await Promise.all([0, 1, 2, 3].map(() => fetchedTask(f, { "x.txt": "x\n" })));
  const stored = await readRecords(f.records);
  assert.deepEqual(new Set(stored.map((record) => record.id)), new Set([first.id, ...others.map((record) => record.id)]));
  const listed = await listRunnerTasks(f.host, { localRoot: f.root, status: false });
  assert.equal(listed.length, 5);
  assert.ok(listed.every((entry) => entry.live === null && entry.note === null));
  assert.deepEqual(await listRunnerTasks(f.host, { localRoot: "/elsewhere", status: false }), []);
  await assert.rejects(findRunnerTask(f.host, "r-ffffffffffff"), /^RunnerTaskError: No runner task r-ffffffffffff was started from this Mac\.$/u);
  await assert.rejects(findRunnerTask(f.host, "not-an-id"), /r- and 12 hexadecimal characters/u);
});

test("a second fetch or apply of the same task is refused while one runs", async () => {
  const f = await fixture();
  const record = await fetchedTask(f, { "locked.txt": "locked\n" });
  let release!: () => void;
  const held = withRunnerTaskOperationLock(f.records, record.id, () => new Promise<void>((done) => (release = done)));
  await new Promise((done) => setTimeout(done, 50));
  await assert.rejects(
    applyRunnerTask(f.host, record),
    new RegExp(`^RunnerTaskError: Another fetch or apply of ${record.id} is running\\. Try again when it has finished\\.$`, "u"),
  );
  assert.equal(existsSync(join(f.root, "locked.txt")), false);
  release();
  await held;
  assert.equal((await applyRunnerTask(f.host, record)).changed, true);
});

test("another process's fetch or apply of the task refuses this one at once", async () => {
  const f = await fixture();
  const record = await fetchedTask(f, { "other.txt": "other\n" });
  const holder = join(f.root, "..", "holder.mts");
  const moduleUrl = new URL("../packages/shared/src/node/runner-tasks/index.ts", import.meta.url).href;
  await writeFile(
    holder,
    `import { withRunnerTaskOperationLock } from ${JSON.stringify(moduleUrl)};\n` +
      `await withRunnerTaskOperationLock(${JSON.stringify(f.records)}, ${JSON.stringify(record.id)}, async () => {\n` +
      `  process.stdout.write("held\\n");\n` +
      `  await new Promise((done) => process.stdin.once("end", done).resume());\n` +
      `});\n`,
  );
  const child = spawn(process.execPath, [...process.execArgv, holder], { stdio: ["pipe", "pipe", "inherit"] });
  try {
    await new Promise<void>((done, fail) => {
      child.stdout.on("data", (chunk: Buffer) => chunk.toString().includes("held") && done());
      child.once("exit", (code) => fail(new Error(`holder exited ${code}`)));
    });
    const started = Date.now();
    await assert.rejects(applyRunnerTask(f.host, record), /Another fetch or apply of r-[0-9a-f]{12} is running/u);
    assert.ok(Date.now() - started < 5_000, "refused without waiting for the other process");
    assert.equal(existsSync(join(f.root, "other.txt")), false);
  } finally {
    child.stdin.end();
    await new Promise((done) => child.once("exit", done));
  }
  assert.equal((await applyRunnerTask(f.host, record)).changed, true);
});

test("a task window's read-only lease never reaches the runner task methods", async () => {
  const { createTaskWindowReadOnlyLeaseChannelServer, TASK_WINDOW_READ_ONLY_LEASE_ERROR } = await import(
    "../packages/desktop/src/host/taskWindowReadOnlyLease.ts"
  );
  const { ServiceChannels } = await import("../packages/shared/src/channels.ts");
  const channels = new Map<string, { call(ctx: string, method: string, arg?: unknown): Promise<unknown> }>();
  const dispatched: string[] = [];
  const server = createTaskWindowReadOnlyLeaseChannelServer(
    { registerChannel: (name: string, channel: { call(ctx: string, method: string, arg?: unknown): Promise<unknown> }) => channels.set(name, channel) } as never,
    { workspacePath: "/Users/dev/app" },
  );
  server.registerChannel(ServiceChannels.Environments, {
    call: (_ctx: string, method: string) => {
      dispatched.push(method);
      return Promise.resolve({});
    },
    listen: () => () => undefined,
  } as never);
  for (const method of ["listRunnerTasks", "startRunnerTask", "getRunnerTask", "fetchRunnerTask", "diffRunnerTask", "applyRunnerTask"]) {
    await assert.rejects(
      channels.get(ServiceChannels.Environments)!.call("host", method, { workspacePath: "/Users/dev/app", id: "r-000000000001" }),
      (error: Error & { code?: string }) => error.code === TASK_WINDOW_READ_ONLY_LEASE_ERROR,
      method,
    );
  }
  assert.deepEqual(dispatched, []);
});
