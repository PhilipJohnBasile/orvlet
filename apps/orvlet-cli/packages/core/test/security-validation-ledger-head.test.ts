// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/security-validation-ledger-head.test.ts
// specs/security-finding-validation.md, "Ledger integrity": rollback, replay and deletion of the
// findings ledger through plain file writes are detected and reported, and the security tools
// accept their default paths when the working directory names the workspace through a symbolic
// link (macOS `/var` for `/private/var`). Only tool calls are used here, so these tests also run
// against older code (where they fail).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { SessionId } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { NodeExecutionAdapter } from "../../adapters/src/exec/node-execution-adapter.ts";
import { PermissionService } from "../src/permission/service.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { securityFindingToolEntry } from "../src/tool/handlers/security-finding.ts";
import { securityReviewToolEntry } from "../src/tool/handlers/security-review.ts";
import { securityValidateToolEntry } from "../src/tool/handlers/security-validate.ts";
import { createToolRegistry } from "../src/tool/registry.ts";

const execFileAsync = promisify(execFile);

// A throwaway home folder: the seal key and head records are never created in the real one.
const HOME = await realpath(await mkdtemp(join(tmpdir(), "orvlet-security-head-home-")));
process.env.HOME = HOME;
test.after(async () => {
  await rm(HOME, { recursive: true, force: true });
});

const THREAT_MODEL = {
  version: 1,
  system: "Synthetic",
  assets: [{ id: "flag", description: "flag" }],
  entryPoints: [{ id: "http", file: "app/server.mjs", symbol: "handleRequest" }],
  threats: [
    {
      id: "T1",
      title: "Leak",
      entryPoint: "http",
      sink: { file: "app/server.mjs", symbol: "leak" },
      reproduction: { command: ["sh", "poc.sh"], reproducedWhen: { exitCode: 0, outputIncludes: "LEAKED" } },
    },
  ],
};

const PATCH = ["--- a/app/server.mjs", "+++ b/app/server.mjs", "@@ -2 +2 @@", "-function leak() { return 'LEAKED'; }", "+function leak() { return 'safe'; }", ""].join("\n");

type Call = (name: string, input: Record<string, unknown>) => Promise<{ success: boolean; output: unknown; error?: string }>;
interface Sarif {
  runs: { versionControlProvenance: { revisionId: string }[]; results: { kind: string; properties: { orvlet: { state: string; unverified?: string } } }[] }[];
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await execFileAsync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd });
  return result.stdout.trim();
}

async function withRepository(
  options: { identity?: string; workingDirectory?: (root: string) => string; marker?: string },
  runTest: (context: { root: string; call: Call; review: { allow: boolean } }) => Promise<void>,
): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-security-head-repo-")));
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-security-head-exec-"));
  const exec = new NodeExecutionAdapter({ outputRootDir: join(scratch, "exec"), commandSandbox: { settingsPath: join(scratch, "sandbox.json") } });
  const registry = createToolRegistry();
  for (const entry of [securityFindingToolEntry, securityValidateToolEntry, securityReviewToolEntry]) registry.register(entry);
  const review = { allow: false };
  try {
    await mkdir(join(root, "app"));
    await mkdir(join(root, ".orvlet"));
    await writeFile(join(root, "app", "server.mjs"), "export function handleRequest() { return leak(); }\nfunction leak() { return 'LEAKED'; }\n");
    await writeFile(join(root, "poc.sh"), "grep -q LEAKED app/server.mjs && echo LEAKED\n");
    // A per-repository file, so two repositories never share a commit.
    await writeFile(join(root, "marker.txt"), `${options.marker ?? root}\n`);
    await writeFile(join(root, ".orvlet", "threat-model.json"), JSON.stringify(THREAT_MODEL));
    await git(root, "init", "-q");
    await git(root, "add", "app", "poc.sh", "marker.txt", ".orvlet/threat-model.json");
    await git(root, "commit", "-q", "-m", "init");
    let calls = 0;
    const workingDirectory = options.workingDirectory ? options.workingDirectory(root) : root;
    await runTest({
      root,
      review,
      call: async (name, input) => {
        const executor = new ToolExecutorImpl({
          registry,
          permissionService: new PermissionService(),
          // Full access runs the ledger writer and runs; security_review always asks (the user's answer).
          permissionBroker: { requestPermission: async () => (review.allow ? { decision: "allow" } : { decision: "deny", reason: "no" }) } as never,
          emitEvent: async () => undefined,
          sessionId: "session" as SessionId,
          sessionStore: { getSession: async () => ({ projectID: "p" }), getProjectPermission: async () => null, saveProjectPermission: async () => null } as never,
          fileSystemPort: new NodeFileSystemAdapter(),
          executionPort: exec,
          workingDirectory,
          workspaceRoot: root,
          ...(options.identity ? { workspaceIdentity: options.identity } : {}),
          mode: "yolo",
        } as never);
        calls += 1;
        const result = await executor.execute({ id: `call_${calls}_${name}`, name, input });
        const error = (result as { error?: { message?: string } }).error?.message;
        return { success: result.success, output: result.output, ...(error ? { error } : {}) };
      },
    });
  } finally {
    await exec.close();
    await rm(root, { recursive: true, force: true });
    await rm(scratch, { recursive: true, force: true });
  }
}

const LEDGER = (root: string) => join(root, ".orvlet", "security-findings.json");

/** record -> reproduce -> propose_patch -> retest: a patch_retested finding written by the tools. */
async function retestedFinding(call: Call): Promise<string> {
  const recorded = await call("security_finding", { action: "record", threat_id: "T1", file: "app/server.mjs", line: 2, title: "Leak", message: "leak() returns the flag" });
  assert.equal(recorded.success, true, JSON.stringify(recorded));
  const id = (recorded.output as { findings: { id: string }[] }).findings[0]!.id;
  const reproduced = await call("security_validate", { finding_id: id, mode: "reproduce" });
  assert.equal((reproduced.output as { finding: { state: string } }).finding.state, "reproduced", JSON.stringify(reproduced));
  const proposed = await call("security_finding", { action: "propose_patch", finding_id: id, patch: PATCH });
  assert.equal(proposed.success, true, JSON.stringify(proposed));
  const retested = await call("security_validate", { finding_id: id, mode: "patch" });
  assert.equal((retested.output as { finding: { state: string } }).finding.state, "patch_retested", JSON.stringify(retested));
  return id;
}

async function exportStates(root: string, call: Call, name: string): Promise<{ states: string[]; kinds: string[]; unverified: (string | undefined)[]; notes: string }> {
  const exported = await call("security_finding", { action: "export_sarif", sarif: `reports/${name}.sarif` });
  assert.equal(exported.success, true, JSON.stringify(exported));
  const sarif = JSON.parse(await readFile(join(root, "reports", `${name}.sarif`), "utf8")) as Sarif;
  const results = sarif.runs.flatMap((run) => run.results);
  return {
    states: results.map((result) => result.properties.orvlet.state),
    kinds: results.map((result) => result.kind),
    unverified: results.map((result) => result.properties.orvlet.unverified),
    notes: (exported.output as { notes: string[] }).notes.join("\n"),
  };
}

test("rollback: writing back an older sealed ledger does not revive a patch approval the user later rejected", async () => {
  await withRepository({}, async ({ root, call, review }) => {
    const id = await retestedFinding(call);
    review.allow = true;
    const approved = await call("security_review", { finding_id: id, decision: "approve_patch" });
    assert.equal(approved.success, true, JSON.stringify(approved));
    const approvedCopy = await readFile(LEDGER(root), "utf8");
    const rejected = await call("security_review", { finding_id: id, decision: "reject_patch", note: "changed my mind" });
    review.allow = false;
    assert.equal(rejected.success, true, JSON.stringify(rejected));
    // A plain file write restores the earlier, sealed copy.
    await writeFile(LEDGER(root), approvedCopy);
    const read = await exportStates(root, call, "rollback");
    assert.deepEqual(read.states, ["reproduced"], "the user's later reject_patch stands");
    assert.equal(read.unverified[0], undefined);
    assert.match(read.notes, /Ledger integrity/u);
    assert.match(read.notes, /older or replaced copy/u);
    assert.match(read.notes, new RegExp(`${id}: an earlier sealed copy \\(state patch_reviewed\\) was written back`, "u"));
    // The revived approval cannot be used to verify a repair either.
    const repair = await call("security_validate", { finding_id: id, mode: "repair", revision: "HEAD" });
    assert.equal(repair.success, false);
    assert.match(repair.error ?? "", /after the user approved a retested patch/u);
  });
});

test("deletion: a reproduced finding removed with a file write is reported and restored", async () => {
  await withRepository({}, async ({ root, call }) => {
    const id = await retestedFinding(call);
    await writeFile(LEDGER(root), JSON.stringify({ version: 1, findings: [] }));
    const read = await exportStates(root, call, "deleted");
    assert.deepEqual(read.states, ["patch_retested"]);
    assert.doesNotMatch(read.notes, /States: none/u);
    assert.match(read.notes, new RegExp(`${id} \\(patch_retested\\) was removed from the file outside the security tools`, "u"));
    // Removing the whole file is reported too.
    await rm(LEDGER(root));
    const missing = await exportStates(root, call, "missing");
    assert.deepEqual(missing.states, ["patch_retested"]);
    assert.match(missing.notes, /The ledger file is missing/u);
    // The next tool write puts the finding back in the file.
    const recorded = await call("security_finding", { action: "record", threat_id: "T1", file: "app/server.mjs", line: 1, title: "Entry", message: "m" });
    assert.equal(recorded.success, true, JSON.stringify(recorded));
    const stored = JSON.parse(await readFile(LEDGER(root), "utf8")) as { findings: { id: string; state: string }[] };
    assert.deepEqual(stored.findings.map((finding) => finding.state), ["patch_retested", "candidate"]);
  });
});

test("replay: a sealed finding copied from another repository's ledger is an unverified candidate", async () => {
  let copied = "";
  await withRepository({ marker: "repository A" }, async ({ root, call }) => {
    await retestedFinding(call);
    copied = await readFile(LEDGER(root), "utf8");
  });
  await withRepository({ marker: "repository B" }, async ({ root, call }) => {
    await writeFile(LEDGER(root), copied);
    const read = await exportStates(root, call, "replay");
    assert.deepEqual(read.states, ["candidate"]);
    assert.equal(read.kinds[0], "review");
    assert.match(read.unverified[0] ?? "", /seal|not a commit in this repository/u);
    assert.match(read.notes, /unverified candidates/u);
  });
});

test("replay with the same workspace identity: a finding whose revision is not in this repository is not trusted", async () => {
  let copied = "";
  // Both sessions claim the same identity (for example a reused folder holding another repository).
  await withRepository({ identity: "shared-identity", marker: "repository A" }, async ({ root, call }) => {
    await retestedFinding(call);
    copied = await readFile(LEDGER(root), "utf8");
  });
  await withRepository({ identity: "shared-identity", marker: "repository B" }, async ({ root, call }) => {
    await writeFile(LEDGER(root), copied);
    const read = await exportStates(root, call, "replay-identity");
    assert.deepEqual(read.states, ["candidate"]);
    assert.match(read.unverified[0] ?? "", /is not a commit in this repository/u);
  });
});

test("the security tools accept their default paths when the working directory names the workspace through a symbolic link", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("macOS names /private/var as /var");
    return;
  }
  await withRepository({ workingDirectory: (root) => root.replace(/^\/private\/var\//u, "/var/") }, async ({ root, call }) => {
    assert.ok(root.startsWith("/private/var/"), `the temporary folder is below /private/var (${root})`);
    const recorded = await call("security_finding", { action: "record", threat_id: "T1", file: "app/server.mjs", line: 2, title: "Leak", message: "m" });
    assert.equal(recorded.success, true, JSON.stringify(recorded));
    assert.equal((recorded.output as { ledger: string }).ledger, ".orvlet/security-findings.json");
    const absolute = await call("security_finding", {
      action: "record",
      threat_id: "T1",
      file: join(root.replace(/^\/private\/var\//u, "/var/"), "app", "server.mjs"),
      line: 1,
      title: "Entry",
      message: "m",
    });
    assert.equal(absolute.success, true, JSON.stringify(absolute));
    const id = (recorded.output as { findings: { id: string }[] }).findings[0]!.id;
    const reproduced = await call("security_validate", { finding_id: id, mode: "reproduce" });
    assert.equal(reproduced.success, true, JSON.stringify(reproduced));
    const read = await exportStates(root, call, "var");
    assert.deepEqual(read.states.sort(), ["candidate", "reproduced"]);
    assert.ok((await stat(join(root, "reports", "var.sarif"))).isFile());
    // A path that really leaves the workspace is still refused.
    const outside = await call("security_finding", { action: "export_sarif", sarif: "../outside.sarif" });
    assert.equal(outside.success, false);
    assert.match(outside.error ?? "", /must be a file inside the workspace/u);
  });
});
