// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/resolve-conflicts.test.ts
// ResolveConflicts (specs/merge-conflicts.md) on a real repository in a merge conflict: bases from
// the index, read-only (HEAD, index and files unchanged), secret files by name only, a single path,
// the permission (read, no approval, plan mode) and the Full-only offer.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { promisify } from "node:util";
import type { PermissionBrokerRequest, SessionId } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { NodeExecutionAdapter } from "../../adapters/src/exec/node-execution-adapter.ts";
import { resolveConflictsToolEntry } from "../src/tool/handlers/resolve-conflicts.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { selectPromptProfileTools } from "../src/tool/prompt-profile-tools.ts";
import { PermissionService } from "../src/permission/service.ts";
import type { ToolExecutionContext } from "../src/tool/types.ts";

const execFileAsync = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", args, { cwd, env: GIT_ENV })).stdout;
const GAP = "a\nb\nc\nd\ne\nf\ng\n";

let root = "";
let scratch = "";
let exec: NodeExecutionAdapter;

before(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-resolve-conflicts-")));
  scratch = await mkdtemp(join(tmpdir(), "orvlet-resolve-conflicts-exec-"));
  exec = new NodeExecutionAdapter({ outputRootDir: join(scratch, "exec"), commandSandbox: { settingsPath: join(scratch, "sandbox.json") } });
  await git(root, "init", "-q", "-b", "main");
  await git(root, "config", "commit.gpgsign", "false");
  await writeFile(join(root, "app.ts"), `one\n${GAP}two\n`);
  await writeFile(join(root, ".env"), "TOKEN=base\n");
  await git(root, "add", ".");
  await git(root, "commit", "-q", "-m", "base");
  await git(root, "checkout", "-q", "-b", "feature");
  await writeFile(join(root, "app.ts"), `ONE feature\n${GAP}two feature\n`);
  await writeFile(join(root, ".env"), "TOKEN=feature\n");
  await git(root, "commit", "-q", "-am", "feature");
  await git(root, "checkout", "-q", "main");
  await writeFile(join(root, "app.ts"), `one main\n${GAP}two main\n`);
  await writeFile(join(root, ".env"), "TOKEN=main\n");
  await git(root, "commit", "-q", "-am", "main");
  await execFileAsync("git", ["merge", "feature"], { cwd: root, env: GIT_ENV }).catch(() => undefined);
});

after(async () => {
  await exec.close();
  await rm(root, { recursive: true, force: true });
  await rm(scratch, { recursive: true, force: true });
});

function context(): ToolExecutionContext {
  return {
    toolCallId: "call",
    traceId: "trace" as never,
    abortSignal: new AbortController().signal,
    fileSystemPort: new NodeFileSystemAdapter(),
    executionPort: exec,
    readFileState: new Map(),
    workingDirectory: root,
    workspaceRoot: root,
    sessionId: "session" as never,
  };
}

test("lists each conflict with base, ours and theirs and changes nothing", async () => {
  const head = await git(root, "rev-parse", "HEAD");
  const index = await git(root, "ls-files", "-s");
  const file = await readFile(join(root, "app.ts"), "utf8");
  const output = (await resolveConflictsToolEntry.handler({}, context())) as {
    operation: string;
    files: { path: string; status: string; hunks: { ours: string[]; theirs: string[]; base: string[] | null }[] }[];
  };
  assert.equal(output.operation, "merge");
  const app = output.files.find((entry) => entry.path === "app.ts")!;
  assert.equal(app.status, "text");
  assert.equal(app.hunks.length, 2);
  assert.deepEqual(app.hunks[0], { ...app.hunks[0], ours: ["one main"], theirs: ["ONE feature"], base: ["one"] });
  assert.deepEqual(app.hunks[1]!.base, ["two"]);
  const secret = output.files.find((entry) => entry.path === ".env")!;
  assert.equal(secret.status, "secret");
  assert.deepEqual(secret.hunks, []);
  const text = resolveConflictsToolEntry.formatModelContent!(output) as string;
  assert.match(text, /^Merge in progress: 2 conflicted file\(s\)\./u);
  assert.match(text, /<<<<<<< ours \(HEAD\)\none main\n\|\|\|\|\|\|\| base\none\n=======\nONE feature\n>>>>>>> theirs \(feature\)/u);
  assert.doesNotMatch(text, /TOKEN=/u, "a secret file's lines never reach the model");
  assert.match(text, /Do not stage, commit, continue or abort/u);
  // Read-only.
  assert.equal(await git(root, "rev-parse", "HEAD"), head);
  assert.equal(await git(root, "ls-files", "-s"), index);
  assert.equal(await readFile(join(root, "app.ts"), "utf8"), file);
});

test("a path narrows the list", async () => {
  const output = (await resolveConflictsToolEntry.handler({ path: "app.ts" }, context())) as { files: { path: string }[] };
  assert.deepEqual(output.files.map((entry) => entry.path), ["app.ts"]);
  const none = (await resolveConflictsToolEntry.handler({ path: "missing-dir" }, context())) as { files: unknown[] };
  assert.deepEqual(none.files, []);
});

test("read permission: no approval, allowed in plan mode; a secret path asks", async () => {
  const registry = createToolRegistry();
  registry.register(resolveConflictsToolEntry);
  const requests: PermissionBrokerRequest[] = [];
  const executor = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        requests.push(request);
        return { decision: "deny", reason: "no" };
      },
    },
    emitEvent: async () => undefined,
    sessionId: "session" as SessionId,
    sessionStore: { getSession: async () => ({ projectID: "p" }), getProjectPermission: async () => null, saveProjectPermission: async () => null } as never,
    fileSystemPort: new NodeFileSystemAdapter(),
    executionPort: exec,
    workingDirectory: root,
    workspaceRoot: root,
    mode: "plan",
  });
  const result = await executor.execute({ id: "call_1", name: "ResolveConflicts", input: {} });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(requests.length, 0);
  const secret = await executor.execute({ id: "call_2", name: "ResolveConflicts", input: { path: ".env" } });
  assert.equal(secret.success, false);
  assert.equal(requests[0]?.optionsPolicy, "secret-read");
});

test("offered with the Full profile only", () => {
  const tools = [{ name: "Read" }, { name: "ResolveConflicts" }, { name: "security_scan" }] as never[];
  const names = (profile: "full" | "compact" | "minimal") =>
    selectPromptProfileTools(tools, { profile, planEnabled: false }).map((tool: { name: string }) => tool.name);
  assert.deepEqual(names("full"), ["Read", "ResolveConflicts", "security_scan"]);
  assert.deepEqual(names("compact"), ["Read"]);
  assert.deepEqual(names("minimal"), ["Read"]);
});
