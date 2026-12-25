// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/security-baseline.test.ts
// specs/security-scan.md, "Fingerprints and the baseline": stable fingerprints, the baseline
// comparison in security_scan, security_baseline writing and merging, and its Edit-like permission.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  PermissionBrokerRequest,
  SecurityBaselineFile,
  SecurityBaselineOutput,
  SecurityScanOutput,
  SessionId,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { NodeExecutionAdapter } from "../../adapters/src/exec/node-execution-adapter.ts";
import { securityBaselineToolEntry } from "../src/tool/handlers/security-baseline.ts";
import { securityScanToolEntry } from "../src/tool/handlers/security-scan.ts";
import { fingerprintFindings } from "../src/tool/security-scan/baseline.ts";
import { scanText } from "../src/tool/security-scan/rules.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { PermissionService } from "../src/permission/service.ts";
import { classifyApprovalReviewerHardLimit } from "../src/permission/reviewer/hard-limits.ts";
import type { ToolExecutionContext } from "../src/tool/types.ts";

const BASELINE = ".orvlet/security-baseline.json";
const EVAL = "export const run = (input: string) => eval(input);\n";
const SQL = 'export const q = (id: string) => db.query("SELECT * FROM t WHERE id = " + id);\n';
const TLS = "https.request({ rejectUnauthorized: false });\n";

async function withProject(run: (root: string, context: () => ToolExecutionContext, exec: NodeExecutionAdapter) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-security-baseline-")));
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-security-baseline-exec-"));
  const exec = new NodeExecutionAdapter({ outputRootDir: join(scratch, "exec"), commandSandbox: { settingsPath: join(scratch, "sandbox.json") } });
  const context = (): ToolExecutionContext => ({
    toolCallId: "call",
    traceId: "trace" as never,
    abortSignal: new AbortController().signal,
    fileSystemPort: new NodeFileSystemAdapter(),
    executionPort: exec,
    readFileState: new Map(),
    workingDirectory: root,
    workspaceRoot: root,
    sessionId: "session" as never,
  });
  try {
    await mkdir(join(root, "src"), { recursive: true });
    await run(root, context, exec);
  } finally {
    await exec.close();
    await rm(root, { recursive: true, force: true });
    await rm(scratch, { recursive: true, force: true });
  }
}

const scan = async (context: ToolExecutionContext, input: Record<string, unknown> = { baseline: BASELINE }) =>
  (await securityScanToolEntry.handler(input, context)) as SecurityScanOutput;
const record = async (context: ToolExecutionContext, input: Record<string, unknown> = {}) =>
  (await securityBaselineToolEntry.handler({ baseline: BASELINE, ...input }, context)) as SecurityBaselineOutput;
const readBaselineFile = async (root: string) => JSON.parse(await readFile(join(root, BASELINE), "utf8")) as SecurityBaselineFile;

test("fingerprints ignore line moves, change with the matched line and number repeats", () => {
  const [first] = fingerprintFindings(scanText("a.ts", EVAL));
  const [moved] = fingerprintFindings(scanText("a.ts", `\n\n\n${EVAL}`));
  const [edited] = fingerprintFindings(scanText("a.ts", EVAL.replace("input", "value")));
  const [otherFile] = fingerprintFindings(scanText("b.ts", EVAL));
  assert.match(first!.fingerprint, /^[0-9a-f]{16}:0$/u);
  assert.equal(moved!.fingerprint, first!.fingerprint);
  assert.equal(moved!.line, 4);
  assert.notEqual(edited!.fingerprint, first!.fingerprint);
  assert.notEqual(otherFile!.fingerprint, first!.fingerprint);
  const twice = fingerprintFindings(scanText("a.ts", `${EVAL}${EVAL}`));
  assert.deepEqual(twice.map((finding) => finding.fingerprint.split(":")[1]), ["0", "1"]);
  assert.equal(twice[0]!.fingerprint.split(":")[0], twice[1]!.fingerprint.split(":")[0]);
});

test("without a baseline file every finding is new; after recording, only new findings are listed", async () => {
  await withProject(async (root, context) => {
    await writeFile(join(root, "src", "a.ts"), EVAL);
    await writeFile(join(root, "src", "b.ts"), SQL);
    const before = await scan(context());
    assert.equal(before.findings.length, 2);
    assert.equal(before.baseline?.status, "missing");
    assert.match(securityScanToolEntry.formatModelContent!(before) as string, /does not exist yet; every finding is new/u);

    const recorded = await record(context());
    assert.deepEqual({ ...recorded, notes: [] }, { path: BASELINE, entries: 2, added: 2, kept: 0, dismissed: 0, dropped: 0, filesScanned: 2, notes: [] });
    const file = await readBaselineFile(root);
    assert.equal(file.version, 1);
    assert.deepEqual(file.findings.map((entry) => [entry.file, entry.status]), [["src/a.ts", "accepted"], ["src/b.ts", "accepted"]]);

    // Nothing new: nothing listed, both known. Moving code keeps it known.
    await writeFile(join(root, "src", "a.ts"), `// header\n\n${EVAL}`);
    const same = await scan(context());
    assert.deepEqual(same.findings, []);
    assert.deepEqual(same.baseline, { path: BASELINE, status: "compared", known: 2, dismissed: 0, resolved: 0 });
    assert.match(securityScanToolEntry.formatModelContent!(same) as string, /^No new findings in 3 scanned file\(s\)\./u, "the baseline file itself is scanned too");

    // A new finding is listed alone; a fixed one counts as resolved.
    await writeFile(join(root, "src", "b.ts"), "export {};\n");
    await writeFile(join(root, "src", "c.ts"), TLS);
    const changed = await scan(context());
    assert.deepEqual(changed.findings.map((finding) => `${finding.file} ${finding.rule}`), ["src/c.ts code.tls-verification-disabled"]);
    assert.deepEqual(changed.baseline, { path: BASELINE, status: "compared", known: 1, dismissed: 0, resolved: 1 });
    // The same scan without a baseline still lists everything.
    assert.equal((await scan(context(), {})).findings.length, 2);
  });
});

test("recording merges: statuses and notes are kept, dismissals survive, unknown dismissals are refused", async () => {
  await withProject(async (root, context) => {
    await writeFile(join(root, "src", "a.ts"), EVAL);
    await writeFile(join(root, "src", "c.ts"), TLS);
    const first = await scan(context());
    const tls = first.findings.find((finding) => finding.file === "src/c.ts")!;
    const refused = await securityBaselineToolEntry.handler({ baseline: BASELINE, dismiss: ["0123456789abcdef:0"] }, context());
    assert.equal((refused as { result?: boolean }).result, false);
    assert.match((refused as { message: string }).message, /Not a current finding or baseline entry: 0123456789abcdef:0/u);
    await assert.rejects(readFile(join(root, BASELINE)), "a refused call writes nothing");

    const dismissed = await record(context(), { dismiss: [tls.fingerprint], note: "test fixture" });
    assert.equal(dismissed.dismissed, 1);
    const scanned = await scan(context());
    assert.deepEqual(scanned.baseline, { path: BASELINE, status: "compared", known: 1, dismissed: 1, resolved: 0 });

    // The dismissed finding disappears and comes back: still dismissed. The fixed accepted one is dropped.
    await writeFile(join(root, "src", "c.ts"), "export {};\n");
    await writeFile(join(root, "src", "a.ts"), "export {};\n");
    const again = await record(context());
    assert.deepEqual([again.kept, again.added, again.dropped, again.dismissed, again.entries], [0, 0, 1, 1, 1]);
    await writeFile(join(root, "src", "c.ts"), TLS);
    const back = await scan(context());
    assert.deepEqual(back.findings, []);
    assert.equal(back.baseline?.dismissed, 1);
    const file = await readBaselineFile(root);
    assert.deepEqual(file.findings, [{ fingerprint: tls.fingerprint, rule: "code.tls-verification-disabled", file: "src/c.ts", status: "dismissed", note: "test fixture" }]);
  });
});

test("an invalid baseline is reported by the scan and never overwritten; the path must stay in the workspace", async () => {
  await withProject(async (root, context) => {
    await writeFile(join(root, "src", "a.ts"), EVAL);
    await mkdir(join(root, ".orvlet"), { recursive: true });
    await writeFile(join(root, BASELINE), '{"version":2}');
    const scanned = await scan(context());
    assert.equal(scanned.baseline?.status, "invalid");
    assert.equal(scanned.findings.length, 1);
    const refused = await securityBaselineToolEntry.handler({ baseline: BASELINE }, context());
    assert.equal((refused as { result?: boolean }).result, false);
    assert.equal(await readFile(join(root, BASELINE), "utf8"), '{"version":2}');
    const outside = await securityBaselineToolEntry.handler({ baseline: "../baseline.json" }, context());
    assert.match((outside as { message: string }).message, /inside the workspace/u);
    const secret = await securityScanToolEntry.handler({ baseline: ".env" }, context());
    assert.match((secret as { message: string }).message, /may contain secrets/u);
  });
});

test("security_baseline asks like Edit and is refused in plan mode; security_scan with a baseline stays read-only", async () => {
  await withProject(async (root, _context, exec) => {
    await writeFile(join(root, "src", "a.ts"), EVAL);
    const registry = createToolRegistry();
    registry.register(securityScanToolEntry);
    registry.register(securityBaselineToolEntry);
    const run = async (mode: "build" | "plan", name: string, input: Record<string, unknown>) => {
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
        mode,
      });
      const result = await executor.execute({ id: "call_1", name, input });
      return { result, requests };
    };
    const recorded = await run("build", "security_baseline", { baseline: BASELINE });
    assert.equal(recorded.result.success, false);
    assert.equal(recorded.requests.length, 1, "asked once");
    await assert.rejects(readFile(join(root, BASELINE)), "denied: nothing written");
    const planned = await run("plan", "security_baseline", { baseline: BASELINE });
    assert.equal(planned.result.success, false);
    assert.equal(planned.requests.length, 0, "plan mode refuses without asking");
    await assert.rejects(readFile(join(root, BASELINE)), "plan mode: nothing written");
    const scanned = await run("plan", "security_scan", { baseline: BASELINE });
    assert.equal(scanned.result.success, true, JSON.stringify(scanned.result));
    assert.equal(scanned.requests.length, 0);
  });
});

test("the approval reviewer treats security_baseline as a file write on its baseline", () => {
  const facts = (input: Record<string, unknown>) =>
    ({ toolName: "security_baseline", input, workingDirectory: "/repo", workspaceRoot: "/repo" }) as never;
  assert.equal(classifyApprovalReviewerHardLimit(facts({ baseline: "/etc/orvlet-baseline.json" })).limited, true);
  assert.equal(classifyApprovalReviewerHardLimit(facts({ baseline: "/repo/security-baseline.json" })).limited, false);
  // `.orvlet` is a configuration folder: the reviewer always leaves that write to the user.
  assert.equal(classifyApprovalReviewerHardLimit(facts({ baseline: "/repo/.orvlet/security-baseline.json" })).limited, true);
  assert.equal(classifyApprovalReviewerHardLimit(facts({})).limited, true, "no baseline: uninspectable");
});

// Fixture values are assembled at run time so this file holds no scannable secret.
const TOKEN_A = `ghp_${"a1B2c3D4e5F6g7H8i9J0k1L2"}`;
const TOKEN_B = `ghp_${"z9Y8x7W6v5U4t3S2r1Q0p9O8"}`;

test("a different secret behind the same redacted snippet, or a change past the snippet, is a new fingerprint", () => {
  const [a] = fingerprintFindings(scanText("a.ts", `const token = "${TOKEN_A}";`));
  const [b] = fingerprintFindings(scanText("a.ts", `const token = "${TOKEN_B}";`));
  assert.equal(a!.snippet, b!.snippet, "both snippets read the same");
  assert.notEqual(a!.fingerprint, b!.fingerprint, "a swapped token is not hidden by the baseline");
  assert.doesNotMatch(JSON.stringify([a, b]), /ghp_|a1B2|z9Y8|lineDigest/u, "neither value nor line digest is returned");
  const long = `export const run = (input: string) => eval(input); // ${"x".repeat(250)}`;
  const [before] = fingerprintFindings(scanText("a.ts", long));
  const [after] = fingerprintFindings(scanText("a.ts", `${long}y`));
  assert.equal(before!.snippet, after!.snippet);
  assert.notEqual(before!.fingerprint, after!.fingerprint);
});

test("a baseline behind a symbolic link out of the workspace is refused and nothing is written", async () => {
  await withProject(async (root, context) => {
    await writeFile(join(root, "src", "a.ts"), EVAL);
    const outside = await realpath(await mkdtemp(join(tmpdir(), "orvlet-security-baseline-outside-")));
    try {
      await symlink(outside, join(root, ".orvlet"));
      const refused = await securityBaselineToolEntry.handler({ baseline: BASELINE }, context());
      assert.equal((refused as { result?: boolean }).result, false);
      assert.match((refused as { message: string }).message, /outside the workspace through a symbolic link/u);
      assert.deepEqual(await readdir(outside), []);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

test("security_baseline's scan path gets the secret-file and outside-folder checks", async () => {
  await withProject(async (root, _context, exec) => {
    await writeFile(join(root, ".env"), "A=b\n");
    const registry = createToolRegistry();
    registry.register(securityBaselineToolEntry);
    const requests: PermissionBrokerRequest[] = [];
    const executor = (mode: "yolo" | "build") =>
      new ToolExecutorImpl({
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
        mode,
      });
    // A file that may contain secrets asks like Read, even with Full access.
    const secret = await executor("yolo").execute({ id: "call_1", name: "security_baseline", input: { baseline: BASELINE, path: ".env" } });
    assert.equal(secret.success, false);
    assert.equal(requests[0]?.optionsPolicy, "secret-read");
    await assert.rejects(readFile(join(root, BASELINE)), "nothing written");
    // A scan folder outside the project (not a temporary folder, which is exempt) asks through the
    // outside-folder permission.
    const outside = await executor("build").execute({ id: "call_2", name: "security_baseline", input: { baseline: BASELINE, path: "/usr" } });
    assert.equal(outside.success, false);
    assert.equal(requests[1]?.optionsPolicy, "external-directory");
  });
});
