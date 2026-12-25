// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/file-permission-hardening.test.ts
// Path rules and secret files (specs/tool-approvals.md, "Path rules for file tools" and "Files that
// may contain secrets"): Edit, Write and Read rules match `./a.txt` and `sub/../a.txt` like `a.txt`;
// on a case-insensitive volume deny and ask rules also match `A.TXT` while allow rules stay exact;
// a file with more than one hard link asks like a secret file.
import assert from "node:assert/strict";
import { link, lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CollaborationMode, PermissionBrokerRequest, PermissionRuleset, SessionId } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { PermissionService, type PermissionContext } from "../src/permission/service.ts";
import { detectCaseInsensitivePaths } from "../src/permission/path-case-sensitivity.ts";
import { resolvePatchRulePolicy } from "../src/tool/apply-patch/rule-policy.ts";
import { resolveAstEditRulePolicy } from "../src/tool/structural/rule-policy.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { resolveSecretReadTargets } from "../src/tool/executor/secret-file-permission.ts";
import { editToolEntry } from "../src/tool/handlers/edit.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import { writeToolEntry } from "../src/tool/handlers/write.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { hardLinkMayExposeSecret } from "@orvlet/shared";

const EDIT_CAPABILITY = {
  riskLevel: "medium",
  sideEffectScope: "workspace",
  needsApproval: true,
  readOnly: false,
  destructive: false,
} as never;

function check(
  toolName: string,
  input: unknown,
  rules: PermissionRuleset,
  extra: Partial<PermissionContext> = {},
  mode: CollaborationMode = "edit",
) {
  const context: PermissionContext = {
    toolName,
    input,
    riskLevel: "medium",
    mode,
    workingDirectory: "/repo",
    ...extra,
  };
  return new PermissionService().checkPermission(context, EDIT_CAPABILITY, rules);
}

test("Edit, Write and Read rules match ./ and .. spellings and the absolute path", () => {
  const deny: PermissionRuleset = { version: 1, deny: [{ toolName: "Edit", ruleContent: "a.txt" }] };
  for (const toolName of ["Edit", "Write"]) {
    for (const written of ["a.txt", "./a.txt", "sub/../a.txt", "/repo/a.txt", "/repo/sub/../a.txt"]) {
      assert.equal(check(toolName, { file_path: written }, deny).decision, "deny", `${toolName} ${written}`);
    }
    assert.notEqual(check(toolName, { file_path: "b.txt" }, deny).decision, "deny", `${toolName} b.txt`);
  }
  const readDeny: PermissionRuleset = { version: 1, deny: [{ toolName: "Read", ruleContent: "config/a.txt" }] };
  assert.equal(check("Read", { file_path: "./config/./a.txt" }, readDeny).decision, "deny");
  const absoluteRule: PermissionRuleset = { version: 1, deny: [{ toolName: "Edit", ruleContent: "/repo/src/*" }] };
  assert.equal(check("Edit", { file_path: "src/x.ts" }, absoluteRule).decision, "deny");
  assert.equal(check("Edit", { file_path: "lib/../src/x.ts" }, absoluteRule).decision, "deny");
  // A path that leaves the working folder is not turned into a relative rule subject.
  assert.notEqual(check("Edit", { file_path: "../repo2/a.txt" }, deny).decision, "deny");
});

test("on a case-insensitive volume deny and ask rules ignore case; allow rules stay exact", () => {
  const deny: PermissionRuleset = { version: 1, deny: [{ toolName: "Edit", ruleContent: "src/a.txt" }] };
  const insensitive = { caseInsensitivePaths: true };
  assert.equal(check("Edit", { file_path: "SRC/A.TXT" }, deny, insensitive).decision, "deny");
  assert.equal(check("Write", { file_path: "./Src/a.TXT" }, deny, insensitive).decision, "deny");
  assert.notEqual(check("Edit", { file_path: "SRC/A.TXT" }, deny).decision, "deny", "case-sensitive volume");
  const wildcard: PermissionRuleset = { version: 1, deny: [{ toolName: "Edit", ruleContent: "secrets/*" }] };
  assert.equal(check("Edit", { file_path: "Secrets/x" }, wildcard, insensitive).decision, "deny");
  const ask: PermissionRuleset = { version: 1, ask: [{ toolName: "Edit", ruleContent: "a.txt" }] };
  assert.equal(check("Edit", { file_path: "A.txt" }, ask, insensitive).decision, "ask");
  const allow: PermissionRuleset = { version: 1, allow: [{ toolName: "Edit", ruleContent: "a.txt" }] };
  assert.equal(check("Edit", { file_path: "a.txt" }, allow, insensitive, "build").decision, "allow");
  assert.equal(check("Edit", { file_path: "A.TXT" }, allow, insensitive, "build").decision, "ask", "allow stays exact");
  assert.equal(check("Edit", { file_path: "./a.txt" }, allow, insensitive, "build").decision, "allow");
});

test("ApplyPatch and ast_edit rules ignore case for deny and ask on a case-insensitive volume", () => {
  const text = ["*** Begin Patch", "*** Update File: SRC/A.TXT", "@@", "-x", "+y", "*** End Patch"].join("\n");
  const policy = resolvePatchRulePolicy({ patch_text: text }, "/repo");
  const rule = [{ toolName: "Edit", ruleContent: "src/a.txt" }];
  assert.equal(policy.evaluateRules("deny", rule), false);
  assert.equal(policy.evaluateRules("deny", rule, { caseInsensitivePaths: true }), true);
  assert.equal(policy.evaluateRules("ask", rule, { caseInsensitivePaths: true }), true);
  assert.equal(policy.evaluateRules("allow", rule, { caseInsensitivePaths: true }), false);
  const ast = resolveAstEditRulePolicy({ path: "SRC/A.TS", apply: true }, "/repo");
  const astRule = [{ toolName: "Edit", ruleContent: "src/a.ts" }];
  assert.equal(ast.evaluateRules("deny", astRule), false);
  assert.equal(ast.evaluateRules("deny", astRule, { caseInsensitivePaths: true }), true);
  assert.equal(ast.evaluateRules("allow", astRule, { caseInsensitivePaths: true }), false);
  const folder = resolveAstEditRulePolicy({ path: "Lib", apply: true }, "/repo");
  assert.equal(folder.evaluateRules("deny", [{ toolName: "Edit", ruleContent: "lib/secret.ts" }], { caseInsensitivePaths: true }), true);
});

test("case sensitivity is detected once per root from the file identity of a case variant", async () => {
  const calls: string[] = [];
  const ids = new Map([
    ["/Volumes/Work/repo", "1:10"],
    ["/Volumes/Work/REPO", "1:10"],
    ["/data/repo", "2:20"],
    ["/data/Repo", "2:21"],
  ]);
  const statFileId = async (path: string) => {
    calls.push(path);
    const id = ids.get(path);
    if (!id) throw Object.assign(new Error("missing"), { code: "not_found" });
    return id;
  };
  assert.equal(await detectCaseInsensitivePaths("/Volumes/Work/repo", statFileId), true);
  assert.equal(await detectCaseInsensitivePaths("/Volumes/Work/repo", statFileId), true);
  assert.equal(calls.filter((path) => path.startsWith("/Volumes")).length, 2, "cached per root");
  assert.equal(await detectCaseInsensitivePaths("/data/repo", statFileId), false);
  // A variant that does not exist means a case-sensitive volume.
  assert.equal(await detectCaseInsensitivePaths("/other/repo", async (path) => (path === "/other/repo" ? "3:1" : undefined)), false);
  // When the root itself cannot be examined, deny and ask rules ignore case (the safe side).
  assert.equal(await detectCaseInsensitivePaths("/gone/repo", async () => undefined), true);
});

function executor(root: string, mode: CollaborationMode, rules: PermissionRuleset | null) {
  const registry = createToolRegistry();
  registry.register(readToolEntry);
  registry.register(editToolEntry);
  registry.register(writeToolEntry);
  const requests: PermissionBrokerRequest[] = [];
  const instance = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        requests.push(request);
        return { decision: "deny", reason: "Denied by the user" };
      },
    },
    emitEvent: async () => undefined,
    sessionId: "session" as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => rules,
      saveProjectPermission: async () => rules,
    } as never,
    fileSystemPort: new NodeFileSystemAdapter(),
    workingDirectory: root,
    workspaceRoot: root,
    mode,
  });
  return {
    requests,
    run: (name: string, input: unknown) => instance.execute({ id: `call_${requests.length}_${name}`, name, input }),
  };
}

async function volumeIsCaseInsensitive(root: string): Promise<boolean> {
  try {
    const [lower, upper] = await Promise.all([lstat(join(root, "a.txt")), lstat(join(root, "A.TXT"))]);
    return lower.ino === upper.ino && lower.dev === upper.dev;
  } catch {
    return false;
  }
}

test("end to end: a deny rule for a.txt refuses ./a.txt, sub/../a.txt and, on this volume, A.TXT", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-rule-paths-")));
  try {
    await writeFile(join(root, "a.txt"), "one\n");
    await mkdir(join(root, "sub"));
    const rules: PermissionRuleset = {
      version: 1,
      deny: [{ toolName: "Edit", ruleContent: "a.txt", reason: "keep a.txt" }],
    };
    const spellings = ["./a.txt", "sub/../a.txt"];
    if (await volumeIsCaseInsensitive(root)) spellings.push("A.TXT", "./sub/../A.txt");
    for (const written of spellings) {
      const run = executor(root, "edit", rules);
      const result = await run.run("Write", { file_path: written, content: "changed\n" });
      assert.equal(result.success, false, written);
      assert.match(JSON.stringify(result), /Denied by your rule: keep a\.txt/u, written);
      assert.equal(run.requests.length, 0, written);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a hard-linked file asks like a secret file; ordinary files and node_modules do not", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-hardlink-")));
  try {
    await writeFile(join(root, ".env"), "API_KEY=sk-hard-link\n");
    await link(join(root, ".env"), join(root, "notes.md"));
    await writeFile(join(root, "plain.md"), "plain\n");
    await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(root, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    await link(join(root, "node_modules", "pkg", "index.js"), join(root, "node_modules", "pkg", "copy.js"));
    const deps = { fileSystemPort: new NodeFileSystemAdapter(), getWorkingDirectory: () => root };
    assert.deepEqual((await resolveSecretReadTargets(deps, "Read", { file_path: "notes.md" })).paths, [join(root, "notes.md")]);
    assert.deepEqual((await resolveSecretReadTargets(deps, "Grep", { pattern: "KEY", path: "notes.md" })).paths, [
      join(root, "notes.md"),
    ]);
    assert.deepEqual((await resolveSecretReadTargets(deps, "Bash", { command: "cat notes.md" })).paths, [join(root, "notes.md")]);
    assert.deepEqual((await resolveSecretReadTargets(deps, "Read", { file_path: "plain.md" })).paths, []);
    assert.deepEqual((await resolveSecretReadTargets(deps, "Read", { file_path: "node_modules/pkg/copy.js" })).paths, []);

    const full = executor(root, "yolo", null);
    const result = await full.run("Read", { file_path: "notes.md" });
    assert.equal(result.success, false);
    assert.equal(full.requests.length, 1);
    assert.equal(full.requests[0]!.optionsPolicy, "secret-read");
    assert.doesNotMatch(JSON.stringify(result), /sk-hard-link/u);
    assert.equal((await full.run("Read", { file_path: "plain.md" })).success, true);
    assert.equal(full.requests.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the shared hard-link helper", () => {
  assert.equal(hardLinkMayExposeSecret("/repo/notes.md", { isFile: true, linkCount: 2 }), true);
  assert.equal(hardLinkMayExposeSecret("/repo/notes.md", { isFile: true, linkCount: 1 }), false);
  assert.equal(hardLinkMayExposeSecret("/repo/dir", { isFile: false, linkCount: 5 }), false);
  assert.equal(hardLinkMayExposeSecret("/repo/node_modules/pkg/index.js", { isFile: true, linkCount: 3 }), false);
});
