// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/security-validation-integrity.test.ts
// specs/security-finding-validation.md, "Ledger integrity" and security_validate step 3: the ledger
// seal and evidence check (a hand-written state or review is never evidence, not even in SARIF), the
// patch application check (the macOS patch exits 0 after "Can't create"), and origin "user".
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { SecurityFindingRecord, SecurityFindingsLedger, SecurityValidationRecord, SessionId } from "@orvlet/contracts";
import { SecurityFindingInputSchema } from "@orvlet/contracts";
import { isOrvletPrivateStatePath } from "@orvlet/shared";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { NodeExecutionAdapter } from "../../adapters/src/exec/node-execution-adapter.ts";
import { PermissionService } from "../src/permission/service.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { securityFindingToolEntry } from "../src/tool/handlers/security-finding.ts";
import { securityReviewToolEntry } from "../src/tool/handlers/security-review.ts";
import { securityValidateToolEntry } from "../src/tool/handlers/security-validate.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { patchApplicationProblem, patchTargets, snapshotPatchTargets } from "../src/tool/security-validation/isolated-run.ts";
import { findingId, sha256 } from "../src/tool/security-validation/ledger.ts";
import {
  checkLedger,
  ledgerHeadPath,
  loadSealKey,
  readLedgerHead,
  reconcileLedger,
  sealedWrite,
  sealFinding,
  securitySealKeyPath,
  stateEvidenceProblem,
  writeLedgerHead,
} from "../src/tool/security-validation/seal.ts";

const execFileAsync = promisify(execFile);

// Every test here uses a throwaway home folder, so no seal key is ever created in the real one.
const HOME = await realpath(await mkdtemp(join(tmpdir(), "orvlet-security-integrity-home-")));
process.env.HOME = HOME;
test.after(async () => {
  await rm(HOME, { recursive: true, force: true });
});

const REV_A = "a".repeat(40);
const BINDING = { identity: "/work/repo", ledger: ".orvlet/security-findings.json" };
const REV_B = "b".repeat(40);
const PATCH = "--- a/app/server.mjs\n+++ b/app/server.mjs\n@@ -1 +1 @@\n-a\n+b\n";

function finding(overrides: Partial<SecurityFindingRecord> = {}): SecurityFindingRecord {
  return {
    id: findingId({ threatId: "T1", file: "app/server.mjs", line: 1, revision: REV_A, origin: "model" }),
    threatId: "T1",
    title: "Traversal",
    message: "req.query.file reaches path.join",
    file: "app/server.mjs",
    line: 1,
    revision: REV_A,
    blob: "c".repeat(40),
    origin: "model",
    state: "candidate",
    validations: [],
    reviews: [],
    createdAt: "2026-10-11T00:00:00.000Z",
    updatedAt: "2026-10-11T00:00:00.000Z",
    ...overrides,
  };
}

function run(overrides: Partial<SecurityValidationRecord> = {}): SecurityValidationRecord {
  return {
    kind: "reproduce",
    revision: REV_A,
    command: ["node", "poc.mjs"],
    exitCode: 0,
    timedOut: false,
    reproduced: true,
    outputSha256: "0",
    outputTail: "",
    durationMs: 1,
    at: "2026-10-11T00:00:00.000Z",
    sandbox: "test",
    ...overrides,
  };
}

/** A complete, honest evidence chain up to repair_verified. */
function verifiedChain(): SecurityFindingRecord {
  const patchSha256 = sha256(PATCH);
  const passedRegression = { command: ["node", "t.mjs"], exitCode: 0, timedOut: false, passed: true };
  return finding({
    state: "repair_verified",
    patch: { sha256: patchSha256, content: PATCH, proposedAt: "t" },
    validations: [
      run(),
      run({ kind: "patch_retest", patchSha256, patchApplied: true, reproduced: false, exitCode: 1, regression: passedRegression }),
      run({ kind: "repair_verify", revision: REV_B, patchSha256, reproduced: false, exitCode: 1, regression: passedRegression }),
    ],
    reviews: [{ decision: "approve_patch", patchSha256, stateBefore: "patch_retested", by: "user", at: "t" }],
  });
}

test("the seal key lives in Orvlet's private state, is created once with mode 0600 and is reused", async () => {
  const path = securitySealKeyPath();
  assert.equal(path, join(HOME, ".orvlet", "cli", "security-findings-seal.key"));
  assert.equal(isOrvletPrivateStatePath(path), true, "agent tools can never read or write the key");
  const first = await loadSealKey(path);
  const second = await loadSealKey(path);
  assert.ok(Buffer.isBuffer(first) && Buffer.isBuffer(second));
  assert.equal(first.toString("hex"), second.toString("hex"));
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const bad = join(HOME, "bad.key");
  await writeFile(bad, "not a key\n");
  assert.match((await loadSealKey(bad) as { error: string }).error, /is not valid/u);
});

test("every state must be backed by its own records", () => {
  assert.equal(stateEvidenceProblem(verifiedChain()), undefined);
  assert.equal(stateEvidenceProblem(finding()), undefined, "a candidate needs nothing");
  // The verifier's forgery: repair_verified with a made-up approve_patch review and no runs.
  const forged = finding({
    state: "repair_verified",
    reviews: [{ decision: "approve_patch", stateBefore: "patch_retested", by: "user", at: "t" }],
  });
  assert.match(stateEvidenceProblem(forged)!, /without a reproduction/u);
  const chain = verifiedChain();
  assert.match(stateEvidenceProblem({ ...chain, validations: chain.validations.slice(0, 2) })!, /repair verification/u);
  assert.match(stateEvidenceProblem({ ...chain, reviews: [] })!, /approval of the current patch/u);
  const retestNotApplied = chain.validations.map((record) => (record.kind === "patch_retest" ? { ...record, patchApplied: false } : record));
  assert.match(stateEvidenceProblem({ ...chain, validations: retestNotApplied })!, /passing retest/u);
  assert.match(stateEvidenceProblem({ ...chain, patch: { ...chain.patch!, content: "other" } })!, /does not match its hash/u);
  assert.match(stateEvidenceProblem(finding({ state: "dismissed" }))!, /dismiss review/u);
  assert.match(stateEvidenceProblem(finding({ state: "reproduced", validations: [run({ revision: REV_B })] }))!, /reproduction at the finding's revision/u);
});

test("an unsealed or inconsistent finding is read as an unverified candidate; a sealed honest one is kept", async () => {
  const key = await loadSealKey();
  assert.ok(Buffer.isBuffer(key));
  const honest = sealFinding(verifiedChain(), key, BINDING);
  const kept = checkLedger({ version: 1, findings: [honest] }, key, BINDING);
  assert.deepEqual(kept.downgraded, []);
  assert.equal(kept.ledger.findings[0]!.state, "repair_verified");

  // A file edit of a sealed finding breaks its seal.
  const edited = { ...honest, origin: "user" as const };
  const read = checkLedger({ version: 1, findings: [edited] }, key, BINDING);
  assert.equal(read.downgraded.length, 1);
  assert.match(read.downgraded[0]!, /missing or wrong seal/u);
  const downgraded = read.ledger.findings[0]!;
  assert.equal(downgraded.state, "candidate");
  assert.equal(downgraded.origin, "import");
  assert.equal(downgraded.importedOrigin, "user");
  assert.equal(downgraded.importedState, "repair_verified");
  assert.deepEqual(downgraded.validations, []);
  assert.deepEqual(downgraded.reviews, []);
  assert.equal(downgraded.patch, undefined);
  assert.equal(downgraded.unverified?.validations.length, 3, "nothing is deleted");
  assert.equal(downgraded.unverified?.reviews.length, 1);

  // Sealed with another user's key: not evidence here either.
  const otherKey = Buffer.alloc(32, 7);
  assert.equal(checkLedger({ version: 1, findings: [sealFinding(verifiedChain(), otherKey, BINDING)] }, key, BINDING).ledger.findings[0]!.state, "candidate");
  // A sealed finding whose records do not back its state (only possible through a defect) is downgraded too.
  const inconsistent = sealFinding({ ...verifiedChain(), validations: [] }, key, BINDING);
  assert.match(checkLedger({ version: 1, findings: [inconsistent] }, key, BINDING).downgraded[0]!, /without a reproduction/u);
  // Once stored as the candidate it is, it reads back unchanged.
  const stored = sealFinding(downgraded, key, BINDING);
  assert.deepEqual(checkLedger({ version: 1, findings: [stored] }, key, BINDING).downgraded, []);
});

test("a seal binds the workspace identity and the ledger path", async () => {
  const key = await loadSealKey();
  assert.ok(Buffer.isBuffer(key));
  const sealed = sealFinding(verifiedChain(), key, BINDING);
  for (const other of [{ ...BINDING, identity: "/work/other" }, { ...BINDING, ledger: "other/ledger.json" }]) {
    const read = checkLedger({ version: 1, findings: [sealed] }, key, other);
    assert.equal(read.ledger.findings[0]!.state, "candidate", JSON.stringify(other));
    assert.match(read.downgraded[0]!, /missing or wrong seal/u);
  }
});

test("the head record: kept in private state, authenticated, and authoritative over the file", async () => {
  const key = await loadSealKey();
  assert.ok(Buffer.isBuffer(key));
  const path = ledgerHeadPath(BINDING);
  assert.equal(isOrvletPrivateStatePath(path), true, "agent tools can never read or write the head record");
  assert.match(path, /\/\.orvlet\/cli\/security-findings-seal\.key\.head-[0-9a-f]{32}\.json$/u);
  assert.notEqual(ledgerHeadPath({ ...BINDING, identity: "/work/other" }), path);
  assert.deepEqual(await readLedgerHead(path, key, BINDING), {}, "none before the first write");

  const older = sealedWrite([finding({ state: "reproduced", validations: [run()] })], key, BINDING, 0, "t1");
  const newer = sealedWrite([finding({ state: "candidate", validations: [run()], reviews: [] })], key, BINDING, older.ledger.sequence!, "t2");
  await writeLedgerHead(path, newer.head, key);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const head = await readLedgerHead(path, key, BINDING);
  assert.ok("head" in head && head.head);
  assert.equal(head.head.sequence, 2);
  // Bound to its ledger: another binding reading this file is refused.
  assert.match((await readLedgerHead(path, key, { ...BINDING, ledger: "x.json" }) as { error: string }).error, /damaged/u);

  const exists = () => true;
  // Rollback: the older sealed copy is reported and Orvlet's record wins.
  const rolledBack = reconcileLedger({ file: older.ledger, head: head.head, key, binding: BINDING, revisionExists: exists });
  assert.equal(rolledBack.ledger.findings[0]!.state, "candidate");
  assert.match(rolledBack.integrity.join(" "), /write 1 but Orvlet's record is at write 2/u);
  assert.match(rolledBack.integrity.join(" "), /an earlier sealed copy \(state reproduced\) was written back/u);
  // Deletion: reported and restored.
  const deleted = reconcileLedger({ file: { version: 1, sequence: 2, findings: [] }, head: head.head, key, binding: BINDING, revisionExists: exists });
  assert.equal(deleted.ledger.findings.length, 1);
  assert.match(deleted.integrity.join(" "), /was removed from the file outside the security tools/u);
  // A sealed entry Orvlet's record never held is not trusted.
  const foreign = sealFinding(finding({ id: "F-000000000000", line: 2 }), key, BINDING);
  const extra = reconcileLedger({ file: { ...newer.ledger, findings: [...newer.ledger.findings, foreign] }, head: head.head, key, binding: BINDING, revisionExists: exists });
  assert.match(extra.downgraded.join(" "), /F-000000000000: it is sealed but Orvlet's record of this ledger never held it/u);
  assert.deepEqual(extra.integrity, []);
  // A revision that is not in this repository is never trusted, not even from the head record.
  const gone = reconcileLedger({ file: newer.ledger, head: head.head, key, binding: BINDING, revisionExists: () => false });
  assert.match(gone.downgraded.join(" "), /is not a commit in this repository/u);
  // The honest case: the file matches the head record.
  const honest = reconcileLedger({ file: newer.ledger, head: head.head, key, binding: BINDING, revisionExists: exists });
  assert.deepEqual([honest.integrity, honest.downgraded, honest.sequence], [[], [], 2]);

  // A head record edited by hand (or with another key) is refused, not trusted.
  const text = JSON.parse(await readFile(path, "utf8")) as { sequence: number };
  await writeFile(path, JSON.stringify({ ...text, sequence: 9 }));
  assert.match((await readLedgerHead(path, key, BINDING) as { error: string }).error, /is damaged/u);
  await rm(path);
});

test("a tool call cannot record a finding as user-reported", () => {
  const base = { action: "record", threat_id: "T1", file: "app/server.mjs", line: 1, title: "t", message: "m" };
  assert.equal(SecurityFindingInputSchema.safeParse({ ...base, origin: "user" }).success, false);
  assert.equal(SecurityFindingInputSchema.safeParse({ ...base, origin: "model" }).success, true);
  const schema = JSON.stringify(securityFindingToolEntry.inputSchema);
  assert.equal(schema.includes('"user"'), false, "the model is never offered origin user");
});

test("patch targets come from file headers followed by a hunk", () => {
  const patch = [
    "--- a/x.txt", "+++ b/x.txt", "@@ -1 +1 @@", "-a", "+b",
    "--- /dev/null", "+++ b/new.txt", "@@ -0,0 +1 @@", "+n",
    "--- a/old.txt", "+++ /dev/null", "@@ -1 +0,0 @@", "-o",
  ].join("\n");
  assert.deepEqual(patchTargets(patch), [
    { path: "x.txt", created: false, deleted: false },
    { path: "new.txt", created: true, deleted: false },
    { path: "old.txt", created: false, deleted: true },
  ]);
});

test("a patch that patch(1) could not write is not counted as applied, whatever its exit code", async () => {
  const copy = await realpath(await mkdtemp(join(tmpdir(), "orvlet-security-patch-")));
  try {
    await mkdir(join(copy, "locked"));
    await writeFile(join(copy, "x.txt"), "a\n");
    await writeFile(join(copy, "locked", "y.txt"), "a\n");
    const patch = "--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-a\n+b\n--- a/locked/y.txt\n+++ b/locked/y.txt\n@@ -1 +1 @@\n-a\n+b\n";
    const patchFile = join(copy, "..", `${copy.split("/").pop()}.patch`);
    await writeFile(patchFile, patch);
    const targets = patchTargets(patch);
    const before = await snapshotPatchTargets(copy, targets);
    assert.ok(!("error" in before));
    await chmod(join(copy, "locked"), 0o555);
    let exitCode = 0;
    let output = "";
    try {
      const result = await execFileAsync("/usr/bin/patch", ["-p1", "--forward", "--batch", "-d", copy, "-i", patchFile]);
      output = `${result.stdout}\n${result.stderr}`;
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string };
      exitCode = failed.code ?? 1;
      output = `${failed.stdout ?? ""}\n${failed.stderr ?? ""}`;
    } finally {
      await chmod(join(copy, "locked"), 0o755);
      await rm(patchFile, { force: true });
    }
    if (process.platform === "darwin") assert.equal(exitCode, 0, "the macOS patch exits 0 after Can't create (the verifier's finding)");
    assert.equal(await readFile(join(copy, "locked", "y.txt"), "utf8"), "a\n", "the locked file was not written");
    const problem = await patchApplicationProblem(copy, targets, before.snapshot, output);
    assert.ok(problem, "the half-applied patch is reported");
    // Even without the failure text, the unchanged file is caught by its hash.
    assert.match((await patchApplicationProblem(copy, targets, before.snapshot, ""))!, /locked\/y\.txt is unchanged/u);
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
});

test("a patch target reached through a symbolic link refuses the patch before it runs", async () => {
  const copy = await realpath(await mkdtemp(join(tmpdir(), "orvlet-security-patch-link-")));
  const outside = await realpath(await mkdtemp(join(tmpdir(), "orvlet-security-patch-outside-")));
  try {
    await writeFile(join(outside, "y.txt"), "a\n");
    await symlink(outside, join(copy, "link"));
    const result = await snapshotPatchTargets(copy, patchTargets("--- a/link/y.txt\n+++ b/link/y.txt\n@@ -1 +1 @@\n-a\n+b\n"));
    assert.match((result as { error: string }).error, /symbolic link/u);
  } finally {
    await rm(copy, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

// ---------------- Through the tool executor (real file system, Git and command sandbox) ----------------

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

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await execFileAsync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd });
  return result.stdout.trim();
}

async function withRepository(runTest: (context: {
  root: string;
  head: string;
  call: (name: string, input: Record<string, unknown>) => Promise<{ success: boolean; output: unknown; error?: string }>;
}) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-security-integrity-repo-")));
  const outside = await realpath(await mkdtemp(join(tmpdir(), "orvlet-security-integrity-outside-")));
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-security-integrity-exec-"));
  const exec = new NodeExecutionAdapter({ outputRootDir: join(scratch, "exec"), commandSandbox: { settingsPath: join(scratch, "sandbox.json") } });
  const registry = createToolRegistry();
  for (const entry of [securityFindingToolEntry, securityValidateToolEntry, securityReviewToolEntry]) registry.register(entry);
  try {
    await mkdir(join(root, "app"));
    await mkdir(join(root, ".orvlet"));
    await writeFile(join(root, "app", "server.mjs"), "export function handleRequest() { return leak(); }\nfunction leak() { return 'LEAKED'; }\n");
    await writeFile(join(root, "poc.sh"), "grep -q LEAKED app/server.mjs && echo LEAKED\n");
    await writeFile(join(outside, "target.txt"), "outside\n");
    await symlink(outside, join(root, "linked"));
    await writeFile(join(root, ".orvlet", "threat-model.json"), JSON.stringify(THREAT_MODEL));
    await git(root, "init", "-q");
    await git(root, "add", "app", "poc.sh", "linked", ".orvlet/threat-model.json");
    await git(root, "commit", "-q", "-m", "init");
    const head = await git(root, "rev-parse", "HEAD");
    let calls = 0;
    await runTest({
      root,
      head,
      call: async (name, input) => {
        const executor = new ToolExecutorImpl({
          registry,
          permissionService: new PermissionService(),
          // Full access runs the ledger writer and runs; the user's review would still ask (denied here).
          permissionBroker: { requestPermission: async () => ({ decision: "deny", reason: "no" }) },
          emitEvent: async () => undefined,
          sessionId: "session" as SessionId,
          sessionStore: { getSession: async () => ({ projectID: "p" }), getProjectPermission: async () => null, saveProjectPermission: async () => null } as never,
          fileSystemPort: new NodeFileSystemAdapter(),
          executionPort: exec,
          workingDirectory: root,
          workspaceRoot: root,
          mode: "yolo",
        });
        calls += 1;
        const result = await executor.execute({ id: `call_${calls}_${name}`, name, input });
        const error = (result as { error?: { message?: string } }).error?.message;
        return { success: result.success, output: result.output, ...(error ? { error } : {}) };
      },
    });
    assert.equal(await readFile(join(outside, "target.txt"), "utf8"), "outside\n", "nothing was written outside");
  } finally {
    await exec.close();
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
    await rm(scratch, { recursive: true, force: true });
  }
}

async function readLedgerFile(root: string): Promise<SecurityFindingsLedger> {
  return JSON.parse(await readFile(join(root, ".orvlet", "security-findings.json"), "utf8")) as SecurityFindingsLedger;
}

test("a hand-written repair_verified with a forged user review is exported as an unverified candidate, not as pass", async () => {
  await withRepository(async ({ root, call }) => {
    const recorded = await call("security_finding", { action: "record", threat_id: "T1", file: "app/server.mjs", line: 2, title: "Leak", message: "leak() returns the flag" });
    assert.equal(recorded.success, true, JSON.stringify(recorded.output));
    const ledger = await readLedgerFile(root);
    assert.match(ledger.findings[0]!.seal ?? "", /^[0-9a-f]{64}$/u, "the tool seals what it writes");
    // The forgery: a plain file write, no tool.
    ledger.findings[0] = {
      ...ledger.findings[0]!,
      state: "repair_verified",
      reviews: [{ decision: "approve_patch", stateBefore: "patch_retested", by: "user", at: new Date().toISOString() }],
    };
    await writeFile(join(root, ".orvlet", "security-findings.json"), JSON.stringify(ledger, null, 2));
    const exported = await call("security_finding", { action: "export_sarif", sarif: "reports/out.sarif" });
    assert.equal(exported.success, true, JSON.stringify(exported.output));
    const notes = (exported.output as { notes: string[] }).notes.join("\n");
    // Orvlet's head record holds the copy the tools wrote; the edit is reported and not used.
    assert.match(notes, /Ledger integrity: .*was changed outside the security tools/u);
    const sarif = JSON.parse(await readFile(join(root, "reports", "out.sarif"), "utf8")) as { runs: { results: { kind: string; properties: { orvlet: { state: string; unverified?: string; reviews: unknown[] } } }[] }[] };
    const result = sarif.runs[0]!.results[0]!;
    assert.notEqual(result.kind, "pass");
    assert.equal(result.kind, "review");
    assert.equal(result.properties.orvlet.state, "candidate");
    assert.deepEqual(result.properties.orvlet.reviews, []);
    // Without that record (moved aside by the user), the forged entry is an unverified candidate.
    for (const name of await readdir(join(HOME, ".orvlet", "cli"))) {
      if (name.includes(".head-")) await rm(join(HOME, ".orvlet", "cli", name));
    }
    const noHead = await call("security_finding", { action: "export_sarif", sarif: "reports/out-no-head.sarif" });
    assert.match((noHead.output as { notes: string[] }).notes.join("\n"), /unverified candidates/u);
    const unrecorded = (JSON.parse(await readFile(join(root, "reports", "out-no-head.sarif"), "utf8")) as typeof sarif).runs[0]!.results[0]!;
    assert.equal(unrecorded.properties.orvlet.state, "candidate");
    assert.match(unrecorded.properties.orvlet.unverified ?? "", /seal/u);
    // A later ledger write keeps the forged records aside, sealed as the candidate it is.
    const proposed = await call("security_finding", { action: "propose_patch", finding_id: ledger.findings[0]!.id, patch: "--- a/app/server.mjs\n+++ b/app/server.mjs\n@@ -2 +2 @@\n-x\n+y\n" });
    assert.equal(proposed.success, false, "a patch needs a real reproduction");
  });
});

test("security_validate: a patch through a committed symbolic link is not applied and the finding stays patch_proposed", async () => {
  await withRepository(async ({ root, call }) => {
    const recorded = await call("security_finding", { action: "record", threat_id: "T1", file: "app/server.mjs", line: 2, title: "Leak", message: "leak() returns the flag" });
    assert.equal(recorded.success, true, JSON.stringify(recorded.output));
    const id = (recorded.output as { findings: { id: string }[] }).findings[0]!.id;
    const reproduced = await call("security_validate", { finding_id: id, mode: "reproduce" });
    assert.equal(reproduced.success, true, JSON.stringify(reproduced.output));
    assert.equal((reproduced.output as { finding: { state: string } }).finding.state, "reproduced", JSON.stringify(reproduced.output));
    // Two files: one ordinary, one behind the committed link to a folder outside the copy.
    const patch = [
      "--- a/app/server.mjs", "+++ b/app/server.mjs", "@@ -2 +2 @@",
      "-function leak() { return 'LEAKED'; }", "+function leak() { return 'safe'; }",
      "--- a/linked/target.txt", "+++ b/linked/target.txt", "@@ -1 +1 @@", "-outside", "+patched",
      "",
    ].join("\n");
    const proposed = await call("security_finding", { action: "propose_patch", finding_id: id, patch });
    assert.equal(proposed.success, true, JSON.stringify(proposed.output));
    const retested = await call("security_validate", { finding_id: id, mode: "patch" });
    const output = retested.output as { finding: { state: string }; validation: SecurityValidationRecord };
    assert.equal(output.validation.patchApplied, false, JSON.stringify(output.validation));
    assert.match(output.validation.error ?? "", /symbolic link/u);
    assert.equal(output.finding.state, "patch_proposed");
    const stored = (await readLedgerFile(root)).findings[0]!;
    assert.equal(stored.state, "patch_proposed");
    // An honest chain written by the tools is trusted on the next read.
    const again = await call("security_finding", { action: "export_sarif", sarif: "reports/honest.sarif" });
    assert.doesNotMatch((again.output as { notes: string[] }).notes.join("\n"), /unverified/u);
  });
});

test("record errors name what is missing and which threats exist, so a small model can correct its call", async () => {
  await withRepository(async ({ call }) => {
    const errorOf = async (input: Record<string, unknown>) => {
      const result = await call("security_finding", { action: "record", ...input });
      assert.equal(result.success, false);
      return result.error ?? "";
    };
    assert.match(await errorOf({ threat_id: "T1", file: "app/server.mjs", line: 2, title: "Leak" }), /missing: message/u);
    assert.match(await errorOf({ threat_id: "T9", file: "app/server.mjs", line: 2, title: "Leak", message: "m" }), /has no threat T9; its threats are T1/u);
  });
});
