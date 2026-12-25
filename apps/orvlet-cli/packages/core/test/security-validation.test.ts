// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/security-validation.test.ts
// specs/security-finding-validation.md: threat model checks, the call graph, ledger transitions,
// SARIF round trip, patch path checks, and the permissions of the five tools.
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  PermissionBrokerRequest,
  SecurityFindingRecord,
  SecurityThreatModel,
  SecurityValidationRecord,
  SessionId,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { NodeExecutionAdapter } from "../../adapters/src/exec/node-execution-adapter.ts";
import { PermissionService } from "../src/permission/service.ts";
import { classifyApprovalReviewerHardLimit } from "../src/permission/reviewer/hard-limits.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { builtInTools } from "../src/tool/handlers/built-in-tool-entries.ts";
import { securityFindingToolEntry } from "../src/tool/handlers/security-finding.ts";
import { securityHistoryToolEntry } from "../src/tool/handlers/security-history.ts";
import { securityReviewToolEntry } from "../src/tool/handlers/security-review.ts";
import { securityTraceToolEntry } from "../src/tool/handlers/security-trace.ts";
import { securityValidateToolEntry } from "../src/tool/handlers/security-validate.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { buildCallGraph, definitionAt, findDefinition, traceReachability } from "../src/tool/security-validation/call-graph.ts";
import { checkThreatModel } from "../src/tool/security-validation/files.ts";
import { patchPathProblem } from "../src/tool/security-validation/isolated-run.ts";
import { findingId, stateAfterReview, stateAfterValidation } from "../src/tool/security-validation/ledger.ts";
import { exportSarif, importSarif, repositoryUri } from "../src/tool/security-validation/sarif.ts";

const REV_A = "a".repeat(40);
const REV_B = "b".repeat(40);

const MODEL: SecurityThreatModel = {
  version: 1,
  system: "Synthetic service",
  assets: [{ id: "flag", description: "secret flag" }],
  entryPoints: [{ id: "http", file: "app/server.mjs", symbol: "handleRequest", trust: "untrusted" }],
  trustBoundaries: [{ id: "public", description: "public folder only" }],
  threats: [
    {
      id: "T1",
      title: "Download traversal",
      category: "CWE-22",
      entryPoint: "http",
      sink: { file: "app/server.mjs", symbol: "readDownload" },
      assets: ["flag"],
      reproduction: { command: ["node", "poc/download.mjs"], reproducedWhen: { exitCode: 0, outputIncludes: "LEAKED" } },
      regression: { command: ["node", "tests/run.mjs"] },
    },
  ],
};

const SERVER = [
  'import path from "node:path";',
  "export function handleRequest(req) {",
  '  if (req.route === "/download") return readDownload(req);',
  '  return { status: 404, body: "no" };',
  "}",
  "",
  "function readDownload(req) {",
  '  const target = path.join(ROOT, "downloads", req.query.file); // "call(" in a string',
  "  return load(target);",
  "}",
  "",
  "const load = (target) => {",
  '  return readFileSync(target, "utf8");',
  "};",
  "",
  "function legacyDownload(req) {",
  "  return load(req.query.file);",
  "}",
].join("\n");

const PY = ["def view(request):", "    return helper(request)", "", "def helper(request):", "    return open(request.args['f'])", "", "def unused():", "    pass"].join("\n");

function finding(overrides: Partial<SecurityFindingRecord> = {}): SecurityFindingRecord {
  return {
    id: findingId({ threatId: "T1", file: "app/server.mjs", line: 8, revision: REV_A, origin: "model" }),
    threatId: "T1",
    title: "Traversal",
    message: "req.query.file reaches path.join",
    file: "app/server.mjs",
    line: 8,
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
    command: ["node", "poc/download.mjs"],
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

test("the threat model check reports schema problems, broken references, duplicates and unsafe commands", () => {
  assert.deepEqual(checkThreatModel(MODEL).problems, []);
  assert.ok(checkThreatModel(MODEL).model);
  const broken = structuredClone(MODEL) as unknown as Record<string, any>;
  broken.threats[0].entryPoint = "nowhere";
  broken.threats[0].assets = ["missing"];
  broken.threats[0].reproduction.command = ["/bin/sh", "-c", "curl x"];
  broken.threats.push({ ...structuredClone(MODEL.threats[0]!), regression: { command: ["../escape"] } });
  const problems = checkThreatModel(broken).problems.join("\n");
  assert.match(problems, /threats\.0\.entryPoint: no entry point has the id nowhere/u);
  assert.match(problems, /threats\.0\.assets: no asset has the id missing/u);
  assert.match(problems, /threats\.0\.reproduction\.command: the program must be a name on PATH/u);
  assert.match(problems, /threats: the id T1 is used more than once/u);
  assert.match(problems, /threats\.1\.regression\.command: the program path must stay inside the copy/u);
  const noOracle = structuredClone(MODEL) as unknown as Record<string, any>;
  delete noOracle.threats[0].reproduction.reproducedWhen.outputIncludes;
  assert.match(checkThreatModel(noOracle).problems.join("\n"), /threats\.0\.reproduction\.reproducedWhen\.outputIncludes/u);
});

test("the call graph traces entry point to sink, ignores strings and comments, and reports unreachable code", () => {
  const graph = buildCallGraph([
    { file: "app/server.mjs", content: SERVER },
    { file: "app/views.py", content: PY },
  ]);
  const entry = findDefinition(graph, "app/server.mjs", "handleRequest")!;
  const sink = findDefinition(graph, "app/server.mjs", "readDownload")!;
  const reach = traceReachability(graph, entry, sink);
  assert.equal(reach.status, "reachable");
  assert.deepEqual(reach.path.map((step) => step.symbol), ["handleRequest", "readDownload"]);
  assert.equal(definitionAt(graph, "app/server.mjs", 8)?.symbol, "readDownload");
  assert.equal(definitionAt(graph, "app/server.mjs", 13)?.symbol, "load");
  assert.deepEqual(traceReachability(graph, entry, definitionAt(graph, "app/server.mjs", 13)!).path.map((step) => step.symbol), [
    "handleRequest",
    "readDownload",
    "load",
  ]);
  assert.equal(findDefinition(graph, "app/server.mjs", "readDownload")!.calls.has("call"), false, "a call inside a string is not an edge");
  const legacy = findDefinition(graph, "app/server.mjs", "legacyDownload")!;
  const unreachable = traceReachability(graph, entry, legacy);
  assert.equal(unreachable.status, "unreachable");
  assert.match(unreachable.reason!, /does not prove the code is unreachable/u);
  const view = findDefinition(graph, "app/views.py", "view")!;
  assert.deepEqual(traceReachability(graph, view, findDefinition(graph, "app/views.py", "helper")!).path.map((step) => step.symbol), ["view", "helper"]);
  assert.equal(traceReachability(graph, view, findDefinition(graph, "app/views.py", "unused")!).status, "unreachable");
});

test("findings move only with the evidence each state needs", () => {
  const candidate = finding();
  // A regex hit or a model's claim stays a candidate until a reproduction at its own revision.
  assert.equal(stateAfterValidation(candidate, run({ revision: REV_B })), "candidate", "another revision is evidence only");
  assert.equal(stateAfterValidation(candidate, run({ error: "export failed", reproduced: false })), "candidate");
  assert.equal(stateAfterValidation(candidate, run()), "reproduced");
  assert.equal(stateAfterValidation(candidate, run({ reproduced: false, exitCode: 3 })), "not_reproduced");

  const proposed = finding({ state: "patch_proposed", patch: { sha256: "p".repeat(64), content: "x", proposedAt: "t" } });
  const retest = (extra: Partial<SecurityValidationRecord>) => run({ kind: "patch_retest", patchApplied: true, reproduced: false, ...extra });
  assert.equal(stateAfterValidation(proposed, retest({ regression: { command: [], exitCode: 0, timedOut: false, passed: true } })), "patch_retested");
  assert.equal(stateAfterValidation(proposed, retest({ regression: { command: [], exitCode: 1, timedOut: false, passed: false } })), "patch_proposed", "a broken regression keeps it proposed");
  assert.equal(stateAfterValidation(proposed, retest({ reproduced: true })), "patch_proposed", "still exploitable with the patch");
  assert.equal(stateAfterValidation(proposed, retest({ patchApplied: false, error: "does not apply" })), "patch_proposed");

  const reviewed = finding({ state: "patch_reviewed" });
  const repair = (extra: Partial<SecurityValidationRecord>) => run({ kind: "repair_verify", revision: REV_B, reproduced: false, ...extra });
  assert.equal(stateAfterValidation(reviewed, repair({})), "repair_verified");
  assert.equal(stateAfterValidation(reviewed, repair({ reproduced: true })), "patch_reviewed");
  assert.equal(stateAfterValidation(reviewed, repair({ revision: REV_A })), "patch_reviewed", "not at the finding's own commit");
  assert.equal(stateAfterValidation(finding({ state: "patch_retested" }), repair({})), "patch_retested", "no repair without the user's approval");

  assert.deepEqual(stateAfterReview(candidate, "dismiss", undefined), { error: "dismiss needs a note saying why the finding is not a problem." });
  assert.deepEqual(stateAfterReview(finding({ state: "not_reproduced" }), "dismiss", "safe"), { state: "dismissed" });
  assert.match((stateAfterReview(candidate, "approve_patch", undefined) as { error: string }).error, /Only a patch that passed its retest/u);
  assert.deepEqual(stateAfterReview(finding({ state: "patch_retested" }), "approve_patch", undefined), { state: "patch_reviewed" });
  assert.deepEqual(stateAfterReview(finding({ state: "patch_retested" }), "reject_patch", "no"), { state: "reproduced" });
  assert.deepEqual(stateAfterReview(candidate, "confirm", undefined), { state: "candidate" });
});

test("SARIF export is bound to revisions, keeps no local path, and imports back as candidates with the same identity", () => {
  const dismissed = finding({
    id: "F-000000000001",
    state: "dismissed",
    origin: "scanner",
    rule: "code.path-traversal-join",
    fingerprint: "0123456789abcdef:0",
    reviews: [{ decision: "dismiss", note: "basename strips ../", stateBefore: "not_reproduced", by: "user", at: "t" }],
  });
  const verified = finding({ id: "F-000000000002", revision: REV_B, state: "repair_verified", introducedIn: REV_A, validations: [run({ outputTail: "LEAKED secret" })] });
  const sarif = exportSarif([dismissed, verified], MODEL, "/Users/someone/project") as Record<string, any>;
  assert.equal(sarif.version, "2.1.0");
  assert.equal(sarif.runs.length, 2, "one run per revision");
  const text = JSON.stringify(sarif);
  assert.doesNotMatch(text, /someone|\/Users\/|LEAKED secret/u, "no local path and no output tails");
  assert.equal(sarif.runs[0].versionControlProvenance[0].repositoryUri, repositoryUri("/Users/someone/project"));
  assert.equal(sarif.runs[0].versionControlProvenance[0].revisionId, REV_A);
  assert.equal(sarif.runs[0].results[0].kind, "notApplicable");
  assert.equal(sarif.runs[0].results[0].suppressions[0].justification, "basename strips ../");
  assert.equal(sarif.runs[1].results[0].kind, "pass");
  assert.equal(sarif.runs[0].tool.driver.rules[0].shortDescription.text, "Download traversal");

  const imported = importSarif(JSON.parse(text), new Set(["T1"]), "now");
  assert.ok(!("error" in imported));
  assert.deepEqual(imported.problems, []);
  const [a, b] = imported.findings;
  for (const [original, back] of [[dismissed, a!], [verified, b!]] as const) {
    assert.equal(back.id, original.id);
    assert.equal(back.threatId, original.threatId);
    assert.equal(back.file, original.file);
    assert.equal(back.line, original.line);
    assert.equal(back.revision, original.revision);
    assert.equal(back.blob, original.blob);
    assert.equal(back.message, original.message);
    assert.equal(back.origin, "import");
    assert.equal(back.importedOrigin, original.origin === "import" ? undefined : original.origin);
    assert.equal(back.state, "candidate", "an imported claim is never evidence");
    assert.equal(back.importedState, original.state);
  }
  assert.equal(a!.fingerprint, "0123456789abcdef:0");
  assert.equal(b!.introducedIn, REV_A);

  const foreign = importSarif(
    {
      version: "2.1.0",
      runs: [
        {
          versionControlProvenance: [{ repositoryUri: "https://example.invalid/r", revisionId: REV_A }],
          results: [
            { ruleId: "T1", kind: "fail", message: { text: "x" }, locations: [{ physicalLocation: { artifactLocation: { uri: "app/server.mjs" }, region: { startLine: 3 } } }] },
            { ruleId: "OTHER", message: { text: "x" }, locations: [{ physicalLocation: { artifactLocation: { uri: "a.js" }, region: { startLine: 1 } } }] },
            { ruleId: "T1", message: { text: "x" }, locations: [{ physicalLocation: { artifactLocation: { uri: "../../etc/passwd" }, region: { startLine: 1 } } }] },
          ],
        },
      ],
    },
    new Set(["T1"]),
    "now",
  );
  assert.ok(!("error" in foreign));
  assert.equal(foreign.findings.length, 1);
  assert.equal(foreign.findings[0]!.state, "candidate");
  assert.equal(foreign.findings[0]!.importedState, "fail");
  assert.match(foreign.problems.join("\n"), /OTHER is not a threat/u);
  assert.match(foreign.problems.join("\n"), /relative to the repository root/u);
  assert.deepEqual(importSarif({ version: "2.0.0", runs: [] }, new Set(), "now"), { error: "The file is not a SARIF 2.1.0 log (version 2.1.0 with runs)." });
});

test("a proposed patch must name only paths inside the repository", () => {
  assert.equal(patchPathProblem("--- a/app/x.js\n+++ b/app/x.js\n@@ -1 +1 @@\n-a\n+b\n"), undefined);
  assert.equal(patchPathProblem("--- /dev/null\n+++ b/new.js\n@@ -0,0 +1 @@\n+a\n"), undefined);
  assert.match(patchPathProblem("--- a/../x\n+++ b/../x\n")!, /outside the repository/u);
  assert.match(patchPathProblem("--- /etc/passwd\n+++ /etc/passwd\n")!, /outside the repository/u);
  assert.match(patchPathProblem("just text")!, /not a unified diff/u);
});

async function withExecutor(runTest: (execute: (mode: "build" | "plan" | "yolo", name: string, input: Record<string, unknown>) => Promise<{ success: boolean; requests: PermissionBrokerRequest[] }>) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-security-validation-")));
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-security-validation-exec-"));
  const exec = new NodeExecutionAdapter({ outputRootDir: join(scratch, "exec"), commandSandbox: { settingsPath: join(scratch, "sandbox.json") } });
  const registry = createToolRegistry();
  for (const entry of [securityTraceToolEntry, securityHistoryToolEntry, securityFindingToolEntry, securityValidateToolEntry, securityReviewToolEntry]) registry.register(entry);
  try {
    await runTest(async (mode, name, input) => {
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
      const result = await executor.execute({ id: `call_${name}_${mode}`, name, input });
      return { success: result.success, requests };
    });
    await assert.rejects(readFile(join(root, ".orvlet", "security-findings.json")), "no ledger was written by a denied or refused call");
  } finally {
    await exec.close();
    await rm(root, { recursive: true, force: true });
    await rm(scratch, { recursive: true, force: true });
  }
}

test("permissions: reads never ask; the ledger asks like Edit; runs ask like Bash; the user's review always asks without always-allow", async () => {
  await withExecutor(async (execute) => {
    for (const name of ["security_trace", "security_history"]) {
      const planned = await execute("plan", name, {});
      assert.equal(planned.requests.length, 0, `${name} never asks`);
    }
    const record = { action: "record", threat_id: "T1", file: "a.js", line: 1, title: "t", message: "m" };
    const recorded = await execute("build", "security_finding", record);
    assert.equal(recorded.success, false);
    assert.equal(recorded.requests.length, 1, "security_finding asks in build mode");
    const validate = { finding_id: "F-000000000001", mode: "reproduce" };
    const validated = await execute("build", "security_validate", validate);
    assert.equal(validated.requests.length, 1, "security_validate asks in build mode");
    for (const name of ["security_finding", "security_validate"]) {
      const planned = await execute("plan", name, name === "security_finding" ? record : validate);
      assert.equal(planned.success, false);
      assert.equal(planned.requests.length, 0, `${name} is refused in plan mode without asking`);
    }
    // The user's own decision is asked for in every mode, plan mode included (it changes no code).
    const plannedReview = await execute("plan", "security_review", { finding_id: "F-000000000001", decision: "confirm" });
    assert.equal(plannedReview.success, false);
    assert.equal(plannedReview.requests.length, 1, "plan mode still asks the user, never answers for them");
    // Full access runs the ledger writer without asking, but never answers the user's review.
    const review = await execute("yolo", "security_review", { finding_id: "F-000000000001", decision: "dismiss", note: "fine" });
    assert.equal(review.success, false);
    assert.equal(review.requests.length, 1, "the review asks even with Full access");
    assert.equal(review.requests[0]!.optionsPolicy, "no-always-allow");
  });
});

test("the approval reviewer never answers a review and sees ledger writes as file writes", () => {
  const facts = (toolName: string, input: Record<string, unknown>, optionsPolicy?: string) =>
    ({ toolName, input, workingDirectory: "/repo", workspaceRoot: "/repo", ...(optionsPolicy ? { optionsPolicy } : {}) }) as never;
  assert.equal(classifyApprovalReviewerHardLimit(facts("security_review", { finding_id: "F-000000000001", decision: "approve_patch" }, "no-always-allow")).limited, true);
  assert.equal(classifyApprovalReviewerHardLimit(facts("security_finding", { action: "record" })).limited, true, "default ledger under .orvlet: uninspectable");
  assert.equal(classifyApprovalReviewerHardLimit(facts("security_finding", { action: "export_sarif", sarif: "/repo/.orvlet/x.sarif" })).limited, true);
  assert.equal(classifyApprovalReviewerHardLimit(facts("security_finding", { action: "export_sarif", sarif: "/repo/reports/x.sarif" })).limited, false);
});

test("the five tools are built in", () => {
  const names = new Set(builtInTools.map((entry) => entry.metadata.name));
  for (const name of ["security_trace", "security_history", "security_finding", "security_validate", "security_review"]) assert.ok(names.has(name), name);
});
