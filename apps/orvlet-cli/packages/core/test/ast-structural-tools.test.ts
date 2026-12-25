// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/ast-structural-tools.test.ts
// ast_grep and ast_edit (specs/patch-and-structural-edit-tools.md) with the real @ast-grep/napi
// engine: matching and meta-variables, folder listing (dependencies and secret files left out),
// preview vs apply, nested matches, non-ASCII sources, invalid patterns and the permission split.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CollaborationMode, PermissionBrokerRequest, PermissionRuleset, SessionId, StructuralSearchPort } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { loadAstGrepStructuralSearch, patternMetaVariables } from "../../adapters/src/structural-search/ast-grep-napi.ts";
import { createStructuralToolEntries } from "../src/tool/handlers/ast-grep.ts";
import { createToolResultDisplay } from "../src/tool/executor/result-display.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { rewriteMatches, substituteRewrite } from "../src/tool/structural/structural-files.ts";
import { PermissionService } from "../src/permission/service.ts";
import type { ToolEntry, ToolExecutionContext, ToolHandlerFailure } from "../src/tool/types.ts";

let port: StructuralSearchPort;
let astGrep: ToolEntry;
let astEdit: ToolEntry;

test.before(async () => {
  const loaded = await loadAstGrepStructuralSearch({});
  assert.ok(loaded, "@ast-grep/napi loads on this host");
  port = loaded;
  [astGrep, astEdit] = createStructuralToolEntries(port) as [ToolEntry, ToolEntry];
});

async function project() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-ast-")));
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "node_modules/dep"), { recursive: true });
  await writeFile(join(root, "src/a.ts"), 'console.log("a");\nconst x = 1;\nconsole.log(x, "two");\n');
  await writeFile(join(root, "src/b.ts"), "export function f() {\n  // console.log(commented)\n  return 2;\n}\n");
  await writeFile(join(root, "src/c.js"), 'console.log("javascript");\n');
  await writeFile(join(root, "node_modules/dep/index.ts"), 'console.log("dependency");\n');
  await writeFile(join(root, ".env.ts"), 'console.log("secret");\n');
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function context(root: string): ToolExecutionContext {
  return {
    toolCallId: "call",
    traceId: "trace" as never,
    abortSignal: new AbortController().signal,
    fileSystemPort: new NodeFileSystemAdapter(),
    readFileState: new Map(),
    workingDirectory: root,
    workspaceRoot: root,
    sessionId: "session" as never,
  };
}

test("meta-variable names and substitution", () => {
  assert.deepEqual([...patternMetaVariables("foo($A, $$$REST, $_)")], [["A", false], ["REST", true]]);
  assert.equal(substituteRewrite("bar($$$REST, $A, $missing, $B)", { A: "1", REST: "2, 3" }), "bar(2, 3, 1, $missing, $B)");
});

test("ast_grep finds syntax matches, skips dependencies and secret files, and reports meta-variables", async () => {
  const { root, cleanup } = await project();
  try {
    const output = (await astGrep.handler({ pattern: "console.log($$$ARGS)", lang: "typescript" }, context(root))) as {
      matches: { file: string; line: number; column: number; text: string; metaVariables?: Record<string, string> }[];
      filesSearched: number;
      secretFilesSkipped: number;
    };
    assert.deepEqual(
      output.matches.map((match) => [match.file, match.line, match.column, match.metaVariables?.ARGS]),
      [
        ["src/a.ts", 1, 1, '"a"'],
        ["src/a.ts", 3, 1, 'x, "two"'],
      ],
    );
    // The comment in b.ts is not code; node_modules and .js files are not TypeScript sources here.
    assert.equal(output.filesSearched, 2);
    assert.equal(output.secretFilesSkipped, 1);
    const text = astGrep.formatModelContent!(output) as string;
    assert.match(text, /src\/a\.ts:3:1: console\.log\(x, "two"\)\n {2}\$ARGS = x, "two"/u);
    assert.match(text, /Left out 1 file\(s\) that may contain secrets/u);
  } finally {
    await cleanup();
  }
});

test("ast_edit previews without writing, then applies all files with a checkpoint and a diff display", async () => {
  const { root, cleanup } = await project();
  try {
    const input = { pattern: "console.log($$$ARGS)", rewrite: "logger.info($$$ARGS)", lang: "typescript" };
    const preview = (await astEdit.handler(input, context(root))) as { applied: boolean; replacements: number; checkpointFiles?: unknown };
    assert.equal(preview.applied, false);
    assert.equal(preview.replacements, 2);
    assert.equal(preview.checkpointFiles, undefined);
    assert.match(astEdit.formatModelContent!(preview) as string, /Preview: 2 match\(es\) in 1 file\(s\)[\s\S]*-console\.log\(x, "two"\);\n\+logger\.info\(x, "two"\);/u);
    assert.equal(await readFile(join(root, "src/a.ts"), "utf8"), 'console.log("a");\nconst x = 1;\nconsole.log(x, "two");\n');
    assert.equal(createToolResultDisplay("ast_edit", preview), undefined, "a preview is not shown as an edit");

    const applied = (await astEdit.handler({ ...input, apply: true }, context(root))) as { applied: boolean; checkpointFiles?: unknown[] };
    assert.equal(applied.applied, true);
    assert.equal(await readFile(join(root, "src/a.ts"), "utf8"), 'logger.info("a");\nconst x = 1;\nlogger.info(x, "two");\n');
    assert.equal(await readFile(join(root, "node_modules/dep/index.ts"), "utf8"), 'console.log("dependency");\n');
    assert.equal(await readFile(join(root, ".env.ts"), "utf8"), 'console.log("secret");\n');
    assert.equal(applied.checkpointFiles?.length, 1);
    assert.equal(createToolResultDisplay("ast_edit", applied)?.kind, "file_diffs");
  } finally {
    await cleanup();
  }
});

test("nested matches rewrite the outermost; non-ASCII text keeps its offsets", () => {
  const source = 'const s = "héllo 🌍"; f(f(1)); f(2);\n';
  const matches = port.findMatches({ language: "typescript", source, pattern: "f($A)" });
  assert.equal(matches.length, 3, "outer, inner and the second call");
  assert.deepEqual(rewriteMatches(source, matches, "g($A)"), {
    content: 'const s = "héllo 🌍"; g(f(1)); g(2);\n',
    replacements: 2,
  });
});

test("an invalid pattern and a missing path fail with a readable message", async () => {
  const { root, cleanup } = await project();
  try {
    const missing = (await astGrep.handler({ pattern: "f($A)", lang: "typescript", path: "nope" }, context(root))) as ToolHandlerFailure;
    assert.equal(missing.result, false);
    assert.match(missing.message, /nope does not exist/u);
    const invalid = (await astGrep.handler({ pattern: "a; b", lang: "typescript", path: "src/a.ts" }, context(root))) as ToolHandlerFailure;
    assert.equal(invalid.result, false, JSON.stringify(invalid));
    assert.match(invalid.message, /The pattern could not be used for typescript: Multiple AST nodes/u);
  } finally {
    await cleanup();
  }
});

function executor(root: string, mode: CollaborationMode, rules: PermissionRuleset | null = null) {
  const registry = createToolRegistry();
  for (const entry of createStructuralToolEntries(port)) registry.register(entry);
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
    sessionStore: { getSession: async () => ({ projectID: "p" }), getProjectPermission: async () => rules, saveProjectPermission: async () => rules } as never,
    fileSystemPort: new NodeFileSystemAdapter(),
    workingDirectory: root,
    workspaceRoot: root,
    mode,
  });
  return { requests, run: (name: string, input: unknown) => instance.execute({ id: `c${requests.length}${name}`, name, input }) };
}

test("the preview needs no approval; apply asks like Edit; plan mode allows search and preview only; a secret path asks", async () => {
  const { root, cleanup } = await project();
  try {
    const build = executor(root, "build");
    const input = { pattern: "console.log($$$A)", rewrite: "info($$$A)", lang: "typescript" };
    assert.equal((await build.run("ast_edit", input)).success, true);
    assert.equal((await build.run("ast_grep", { pattern: "f()", lang: "typescript" })).success, true);
    assert.equal(build.requests.length, 0);
    assert.equal((await build.run("ast_edit", { ...input, apply: true })).success, false);
    assert.equal(build.requests.length, 1);
    assert.equal(await readFile(join(root, "src/a.ts"), "utf8"), 'console.log("a");\nconst x = 1;\nconsole.log(x, "two");\n');

    const plan = executor(root, "plan");
    assert.equal((await plan.run("ast_grep", { pattern: "f()", lang: "typescript" })).success, true);
    assert.equal((await plan.run("ast_edit", input)).success, true);
    assert.equal((await plan.run("ast_edit", { ...input, apply: true })).success, false);

    const edits = executor(root, "edit");
    assert.equal((await edits.run("ast_edit", { ...input, apply: true })).success, true);
    assert.equal(edits.requests.length, 0, "Accept edits allows it like Edit");

    const secret = executor(root, "yolo");
    assert.equal((await secret.run("ast_grep", { pattern: "console.log($A)", lang: "typescript", path: ".env.ts" })).success, false);
    assert.equal(secret.requests[0]?.optionsPolicy, "secret-read");
  } finally {
    await cleanup();
  }
});

test("an Edit deny or ask rule for a file inside the rewritten folder applies to ast_edit", async () => {
  const { root, cleanup } = await project();
  const original = 'console.log("a");\nconst x = 1;\nconsole.log(x, "two");\n';
  try {
    const input = { pattern: "console.log($$$A)", rewrite: "info($$$A)", lang: "typescript", apply: true };
    for (const ruleContent of ["src/a.ts", join(root, "src/a.ts"), "src/*.ts"]) {
      for (const path of [undefined, ".", "src"]) {
        const denied = executor(root, "edit", { version: 1, deny: [{ toolName: "Edit", ruleContent }] });
        const result = await denied.run("ast_edit", path === undefined ? input : { ...input, path });
        assert.equal(result.success, false, `deny ${ruleContent} applies to path ${String(path)}`);
        assert.equal(await readFile(join(root, "src/a.ts"), "utf8"), original);
      }
    }
    const asked = executor(root, "edit", { version: 1, ask: [{ toolName: "Edit", ruleContent: "src/a.ts" }] });
    assert.equal((await asked.run("ast_edit", input)).success, false);
    assert.equal(asked.requests.length, 1, "the ask rule asks");
    // A rule for a file outside the target does not block a narrower rewrite, and a preview stays free.
    const other = executor(root, "edit", { version: 1, deny: [{ toolName: "Edit", ruleContent: "src/b.ts" }] });
    assert.equal((await other.run("ast_edit", { ...input, path: "src/a.ts" })).success, true);
    const preview = executor(root, "edit", { version: 1, deny: [{ toolName: "Edit", ruleContent: "src/b.ts" }] });
    assert.equal((await preview.run("ast_edit", { ...input, apply: false })).success, true);
  } finally {
    await cleanup();
  }
});
