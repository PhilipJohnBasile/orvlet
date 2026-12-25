// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/apply-patch.test.ts
// ApplyPatch (specs/patch-and-structural-edit-tools.md): parser, fuzzy matching and its failure
// message, atomicity (hunk failure and write failure), workspace containment, secret files, move,
// delete, add over an existing file, stale reads, the offer gate and the reviewer hard limits.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  CollaborationMode,
  FileSystemPort,
  PermissionBrokerRequest,
  PermissionRuleset,
  SessionId,
} from "@orvlet/contracts";
import { prefersApplyPatch } from "@orvlet/shared";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { applyHunks } from "../src/tool/apply-patch/apply.ts";
import { listPatchPathsLenient, parsePatch, PatchParseError } from "../src/tool/apply-patch/parse.ts";
import { resolvePatchRulePolicy } from "../src/tool/apply-patch/rule-policy.ts";
import { applyPatchToolEntry } from "../src/tool/handlers/apply-patch.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { createToolResultDisplay } from "../src/tool/executor/result-display.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { selectPromptProfileTools } from "../src/tool/prompt-profile-tools.ts";
import { PermissionService } from "../src/permission/service.ts";
import { classifyApprovalReviewerHardLimit } from "../src/permission/reviewer/hard-limits.ts";
import { getMultiFileMutationCheckpointCandidates } from "../src/runtime/helpers/rewind.ts";
import type { ReadFileStateMap, ToolExecutionContext, ToolHandlerFailure } from "../src/tool/types.ts";

const patch = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");

async function project(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-apply-patch-")));
  await writeFile(join(root, "a.txt"), "one\ntwo\nthree\n");
  await writeFile(join(root, "b.txt"), "alpha\nbeta\ngamma\n");
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function context(root: string, fileSystemPort: FileSystemPort = new NodeFileSystemAdapter()): ToolExecutionContext {
  const readFileState: ReadFileStateMap = new Map();
  return {
    toolCallId: "call",
    traceId: "trace" as never,
    abortSignal: new AbortController().signal,
    fileSystemPort,
    readFileState,
    workingDirectory: root,
    workspaceRoot: root,
    sessionId: "session" as never,
  };
}

async function run(root: string, text: string, ctx = context(root)) {
  return (await applyPatchToolEntry.handler({ patch_text: text }, ctx)) as Record<string, unknown> | ToolHandlerFailure;
}

function isFailure(value: unknown): value is ToolHandlerFailure {
  return typeof value === "object" && value !== null && (value as { result?: unknown }).result === false;
}

test("the parser reads every operation, a heredoc wrapper and anchors", () => {
  const text = [
    "apply_patch <<'EOF'",
    "*** Begin Patch",
    "*** Add File: new.txt",
    "+hello",
    "+world",
    "*** Update File: src/app.ts",
    "*** Move to: src/main.ts",
    "@@ class App",
    "@@ start() {",
    " keep",
    "-old",
    "+new",
    "*** End of File",
    "*** Delete File: gone.txt",
    "*** End Patch",
    "EOF",
  ].join("\n");
  const operations = parsePatch(text);
  assert.deepEqual(operations[0], { type: "add", path: "new.txt", content: "hello\nworld\n" });
  const update = operations[1]!;
  assert.equal(update.type, "update");
  if (update.type !== "update") return;
  assert.equal(update.movePath, "src/main.ts");
  assert.deepEqual(update.hunks[0]!.anchors, ["class App", "start() {"]);
  assert.equal(update.hunks[0]!.endOfFile, true);
  assert.deepEqual(operations[2], { type: "delete", path: "gone.txt" });
  assert.deepEqual(listPatchPathsLenient(text), ["new.txt", "src/app.ts", "src/main.ts", "gone.txt"]);
});

test("syntax errors name the line; lenient path listing still finds file headers", () => {
  assert.throws(() => parsePatch("*** Update File: a.txt\n-x\n+y"), (error: unknown) => error instanceof PatchParseError && /Begin Patch/u.test(error.message));
  assert.throws(() => parsePatch(patch("*** Add File: a.txt", "no plus")), /must start with "\+".*patch line 3/u);
  assert.throws(() => parsePatch(patch("*** Update File: a.txt", "@@", "?bad")), /Hunk lines must start/u);
  assert.throws(() => parsePatch(patch("*** Frobnicate: a.txt")), /Expected/u);
  assert.throws(() => parsePatch("*** Begin Patch\n*** Delete File: a.txt"), /must end with/u);
  assert.deepEqual(listPatchPathsLenient("*** Update File: .env\n?garbage"), [".env"]);
});

test("matching tolerates whitespace and typographic punctuation and keeps the file's context lines", () => {
  const content = "function greet() {\n    return “hello”;   \n}\n";
  const hunks = (parsePatch(patch("*** Update File: x.js", "@@ function greet() {", '  return "hello";', "+  // done", " }")) [0] as { hunks: never[] }).hunks;
  const result = applyHunks(content, hunks, "x.js");
  assert.equal(result.ok, true);
  if (!result.ok) return;
  // The file's own context line (indentation, curly quotes, trailing spaces) is kept.
  assert.equal(result.content, "function greet() {\n    return “hello”;   \n  // done\n}\n");
});

test("a context mismatch fails with the expected lines and the closest match", () => {
  const content = "a\nb\nc\nd\ne\n";
  const hunks = (parsePatch(patch("*** Update File: x.txt", "@@", " b", "-c changed", "+C", " d")) [0] as { hunks: never[] }).hunks;
  const result = applyHunks(content, hunks, "x.txt");
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.message, /Failed to apply hunk 1 of x\.txt/u);
  assert.match(result.message, /Expected:\n {2}b\n {2}c changed\n {2}d/u);
  assert.match(result.message, /Closest match starts at line 2:\n {2}b\n {2}c\n {2}d/u);
  const anchor = (parsePatch(patch("*** Update File: x.txt", "@@ nowhere", "-a", "+A")) [0] as { hunks: never[] }).hunks;
  const anchored = applyHunks(content, anchor, "x.txt");
  assert.equal(anchored.ok, false);
  if (!anchored.ok) assert.match(anchored.message, /Could not find the line "@@ nowhere"/u);
});

test("end-of-file hunks, pure insertions and several hunks in order", () => {
  const content = "x\ny\nx\ny\n";
  const eof = (parsePatch(patch("*** Update File: f", "@@", " x", "-y", "+Y", "*** End of File")) [0] as { hunks: never[] }).hunks;
  const atEnd = applyHunks(content, eof, "f");
  assert.deepEqual(atEnd, { ok: true, content: "x\ny\nx\nY\n" });
  const two = (parsePatch(patch("*** Update File: f", "@@", "-x", "+1", "@@", "-x", "+2")) [0] as { hunks: never[] }).hunks;
  assert.deepEqual(applyHunks(content, two, "f"), { ok: true, content: "1\ny\n2\ny\n" });
  const insert = (parsePatch(patch("*** Update File: f", "@@", "+z")) [0] as { hunks: never[] }).hunks;
  assert.deepEqual(applyHunks(content, insert, "f"), { ok: true, content: "x\ny\nx\ny\nz\n" });
});

test("a multi-file patch applies; the result carries per-file diffs and checkpoint entries", async () => {
  const { root, cleanup } = await project();
  try {
    const output = await run(
      root,
      patch("*** Update File: a.txt", "@@", " one", "-two", "+TWO", "*** Add File: dir/c.txt", "+new", "*** Delete File: b.txt"),
    );
    assert.equal(isFailure(output), false, JSON.stringify(output));
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "one\nTWO\nthree\n");
    assert.equal(await readFile(join(root, "dir/c.txt"), "utf8"), "new\n");
    await assert.rejects(stat(join(root, "b.txt")));
    const out = output as { summary: string; files: { additions: number; deletions: number }[] };
    assert.equal(out.summary, "M a.txt\nA dir/c.txt\nD b.txt");
    assert.deepEqual(out.files.map((file) => [file.additions, file.deletions]), [[1, 1], [1, 0], [0, 3]]);
    const checkpoint = getMultiFileMutationCheckpointCandidates(output);
    assert.equal(checkpoint?.length, 3);
    assert.equal(checkpoint?.find((entry) => entry.filePath.endsWith("b.txt"))?.deletedAfter, true);
    const display = createToolResultDisplay("ApplyPatch", output);
    assert.equal(display?.kind, "file_diffs");
    assert.equal(display?.kind === "file_diffs" ? display.files.length : 0, 3);
    assert.match(applyPatchToolEntry.formatModelContent!(output) as string, /The patch was applied\.\nM a\.txt/u);
  } finally {
    await cleanup();
  }
});

test("atomicity: a failing hunk in the second file leaves the first file untouched", async () => {
  const { root, cleanup } = await project();
  try {
    const output = await run(
      root,
      patch("*** Update File: a.txt", "@@", "-one", "+ONE", "*** Update File: b.txt", "@@", "-delta", "+DELTA", "*** Add File: c.txt", "+c"),
    );
    assert.equal(isFailure(output), true);
    assert.match((output as ToolHandlerFailure).message, /hunk 1 of b\.txt/u);
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "one\ntwo\nthree\n");
    await assert.rejects(stat(join(root, "c.txt")));
  } finally {
    await cleanup();
  }
});

test("atomicity: a write failure restores the files already written and removes created ones", async () => {
  const { root, cleanup } = await project();
  try {
    const real = new NodeFileSystemAdapter();
    let writes = 0;
    const failing = new Proxy(real, {
      get(target, property, receiver) {
        if (property === "writeTextFile") {
          return async (...args: Parameters<FileSystemPort["writeTextFile"]>) => {
            writes += 1;
            // The third write of the commit fails (a.txt and new.txt were written before it).
            if (writes === 3) throw new Error("disk full");
            return target.writeTextFile(...args);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as FileSystemPort;
    const output = await run(
      root,
      patch("*** Update File: a.txt", "@@", "-one", "+ONE", "*** Add File: new.txt", "+n", "*** Update File: b.txt", "@@", "-alpha", "+ALPHA"),
      context(root, failing),
    );
    assert.equal(isFailure(output), true);
    assert.match((output as ToolHandlerFailure).message, /Could not write b\.txt: disk full\. The 2 file\(s\) already written were restored\./u);
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "one\ntwo\nthree\n");
    assert.equal(await readFile(join(root, "b.txt"), "utf8"), "alpha\nbeta\ngamma\n");
    await assert.rejects(stat(join(root, "new.txt")));
  } finally {
    await cleanup();
  }
});

test("containment: paths outside the workspace, through a link or as a move target are refused before anything is written", async () => {
  const { root, cleanup } = await project();
  const outside = await realpath(await mkdtemp(join(tmpdir(), "orvlet-apply-patch-outside-")));
  try {
    await symlink(outside, join(root, "linked"));
    for (const text of [
      patch("*** Update File: a.txt", "@@", "-one", "+ONE", "*** Add File: ../escape.txt", "+x"),
      patch("*** Add File: " + join(outside, "abs.txt"), "+x"),
      patch("*** Add File: linked/through-link.txt", "+x"),
      patch("*** Update File: a.txt", "*** Move to: ../moved.txt", "@@", "-one", "+ONE"),
    ]) {
      const output = await run(root, text);
      assert.equal(isFailure(output), true, text);
      assert.match((output as ToolHandlerFailure).message, /outside the workspace/u, text);
    }
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "one\ntwo\nthree\n");
    await assert.rejects(stat(join(outside, "through-link.txt")));
    await assert.rejects(stat(join(outside, "abs.txt")));
  } finally {
    await cleanup();
    await rm(outside, { recursive: true, force: true });
  }
});

test("move with a change, delete, add over an existing file and a missing file", async () => {
  const { root, cleanup } = await project();
  try {
    const moved = await run(root, patch("*** Update File: a.txt", "*** Move to: sub/renamed.txt", "@@", " one", "-two", "+2"));
    assert.equal(isFailure(moved), false, JSON.stringify(moved));
    await assert.rejects(stat(join(root, "a.txt")));
    assert.equal(await readFile(join(root, "sub/renamed.txt"), "utf8"), "one\n2\nthree\n");
    assert.equal((moved as { summary: string }).summary, "R a.txt -> sub/renamed.txt");
    const entries = getMultiFileMutationCheckpointCandidates(moved)!;
    assert.deepEqual(entries.map((entry) => [entry.filePath.slice(root.length + 1), entry.originalFile === null, entry.deletedAfter === true]), [
      ["sub/renamed.txt", true, false],
      ["a.txt", false, true],
    ]);

    const existing = await run(root, patch("*** Add File: b.txt", "+x"));
    assert.match((existing as ToolHandlerFailure).message, /already exists/u);
    const missing = await run(root, patch("*** Delete File: nope.txt"));
    assert.match((missing as ToolHandlerFailure).message, /does not exist/u);
    const duplicate = await run(root, patch("*** Delete File: b.txt", "*** Update File: b.txt", "@@", "-alpha", "+A"));
    assert.match((duplicate as ToolHandlerFailure).message, /more than once/u);
    const invalid = await run(root, "not a patch");
    assert.match((invalid as ToolHandlerFailure).message, /^Invalid patch: The patch must start/u);
  } finally {
    await cleanup();
  }
});

test("a file read in this task and changed on disk since is refused as stale", async () => {
  const { root, cleanup } = await project();
  try {
    const ctx = context(root);
    await readToolEntry.handler({ file_path: join(root, "a.txt") }, ctx);
    await new Promise((done) => setTimeout(done, 20));
    await writeFile(join(root, "a.txt"), "one\ntwo\nthree\nfour\n");
    const output = await run(root, patch("*** Update File: a.txt", "@@", "-one", "+ONE"), ctx);
    assert.equal(isFailure(output), true);
    assert.match((output as ToolHandlerFailure).message, /modified since read/u);
  } finally {
    await cleanup();
  }
});

function executor(root: string, mode: CollaborationMode, rules: PermissionRuleset | null = null) {
  const registry = createToolRegistry();
  registry.register(applyPatchToolEntry);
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
    run: (input: unknown) => instance.execute({ id: `call_${requests.length}`, name: "ApplyPatch", input }),
  };
}

test("a patch that names a secret file asks with the secret prompt, even in Full access", async () => {
  const { root, cleanup } = await project();
  try {
    await writeFile(join(root, ".env"), "TOKEN=sk-test\n");
    const full = executor(root, "yolo");
    const result = await full.run({ patch_text: patch("*** Update File: .env", "@@", "-TOKEN=sk-test", "+TOKEN=x") });
    assert.equal(result.success, false);
    assert.equal(full.requests.length, 1);
    assert.equal(full.requests[0]!.optionsPolicy, "secret-read");
    assert.equal(await readFile(join(root, ".env"), "utf8"), "TOKEN=sk-test\n");

    // Accept-edits mode allows an ordinary patch without asking, like Edit.
    const edits = executor(root, "edit");
    const ordinary = await edits.run({ patch_text: patch("*** Update File: a.txt", "@@", "-one", "+ONE") });
    assert.equal(ordinary.success, true, JSON.stringify(ordinary));
    assert.equal(edits.requests.length, 0);
    // Build mode asks like Edit; plan mode refuses.
    const build = executor(root, "build");
    assert.equal((await build.run({ patch_text: patch("*** Add File: z.txt", "+z") })).success, false);
    assert.equal(build.requests.length, 1);
    assert.equal(build.requests[0]!.optionsPolicy, undefined);
  } finally {
    await cleanup();
  }
});

test("Edit project rules cover a patch only when they cover every file", async () => {
  const { root, cleanup } = await project();
  try {
    const text = patch("*** Update File: a.txt", "@@", "-one", "+ONE", "*** Update File: b.txt", "@@", "-alpha", "+A");
    const policy = resolvePatchRulePolicy({ patch_text: text }, root);
    assert.equal(policy.evaluateRules("allow", [{ toolName: "Edit", ruleContent: "a.txt" }]), false);
    assert.equal(policy.evaluateRules("allow", [{ toolName: "Edit", ruleContent: `${root}/*` }]), true);
    assert.equal(policy.evaluateRules("deny", [{ toolName: "Edit", ruleContent: "b.txt" }]), true);
    assert.equal(policy.evaluateRules("allow", [{ toolName: "ApplyPatch" }]), true);
    assert.deepEqual(policy.suggestedPermissionUpdates[0], {
      type: "addRules",
      behavior: "allow",
      rules: [
        { toolName: "ApplyPatch", ruleContent: join(root, "a.txt") },
        { toolName: "ApplyPatch", ruleContent: join(root, "b.txt") },
      ],
    });
    const allowOne = executor(root, "build", { version: 1, allow: [{ toolName: "Edit", ruleContent: "a.txt" }] });
    assert.equal((await allowOne.run({ patch_text: text })).success, false);
    assert.equal(allowOne.requests.length, 1, "one file is not covered: asks");
    const allowAll = executor(root, "build", { version: 1, allow: [{ toolName: "Edit", ruleContent: `${root}/*` }] });
    assert.equal((await allowAll.run({ patch_text: text })).success, true);
    assert.equal(allowAll.requests.length, 0);
  } finally {
    await cleanup();
  }
});

test("the approval reviewer limits patches outside the workspace, to secrets or unparseable", () => {
  const facts = (patchText: string) => ({ toolName: "ApplyPatch", input: { patch_text: patchText }, riskLevel: "medium", workspaceRoot: "/repo" });
  assert.equal(classifyApprovalReviewerHardLimit(facts(patch("*** Add File: src/a.ts", "+x"))).limited, false);
  const outside = classifyApprovalReviewerHardLimit(facts(patch("*** Add File: ../x.ts", "+x")));
  assert.equal(outside.limited && outside.category, "outside_workspace");
  const secret = classifyApprovalReviewerHardLimit(facts(patch("*** Delete File: .env")));
  assert.equal(secret.limited && secret.category, "credentials");
  const broken = classifyApprovalReviewerHardLimit(facts("*** Add File: a"));
  assert.equal(broken.limited && broken.category, "uninspectable");
});

test("ApplyPatch is offered only to patch-trained models and never in Minimal", () => {
  for (const id of ["gpt-5", "gpt-5-codex", "openai/gpt-oss-120b", "o3", "gpt-4.1-mini"]) assert.equal(prefersApplyPatch(id), true, id);
  for (const id of ["gpt-4o", "gpt-4", "gpt-3.5-turbo", "qwen3-coder", "claude-sonnet", "llama3", "fixture-model"]) {
    assert.equal(prefersApplyPatch(id), false, id);
  }
  const tools = ["Read", "Edit", "ApplyPatch", "Bash"].map((name) => ({ name, description: name, inputSchema: { type: "object" } }));
  const names = (profile: "compact" | "minimal" | undefined, offerApplyPatch: boolean) =>
    selectPromptProfileTools(tools as never, { profile, planEnabled: false, offerApplyPatch }).map((tool: { name: string }) => tool.name);
  assert.deepEqual(names(undefined, true), ["Read", "Edit", "ApplyPatch", "Bash"]);
  assert.deepEqual(names(undefined, false), ["Read", "Edit", "Bash"]);
  assert.deepEqual(names("compact", true), ["Read", "Edit", "ApplyPatch", "Bash"]);
  assert.deepEqual(names("minimal", true), ["Read", "Edit", "Bash"]);
});

test("a directory that exists only as a parent is resolved for containment", async () => {
  const { root, cleanup } = await project();
  try {
    await mkdir(join(root, "deep"), { recursive: true });
    const output = await run(root, patch("*** Add File: deep/new/dir/file.txt", "+ok"));
    assert.equal(isFailure(output), false, JSON.stringify(output));
    assert.equal(await readFile(join(root, "deep/new/dir/file.txt"), "utf8"), "ok\n");
  } finally {
    await cleanup();
  }
});

test("a link to a secret file asks even when it is not among the first paths of a long patch", async () => {
  const { root, cleanup } = await project();
  try {
    await writeFile(join(root, ".env"), "TOKEN=sk-live-secret\n");
    await symlink(join(root, ".env"), join(root, "notes.txt"));
    const adds = Array.from({ length: 20 }, (_, index) => [`*** Add File: pad/${index}.txt`, "+x"]).flat();
    // A move copies the linked file's content into a new file and into the result's diff.
    const text = patch(...adds, "*** Update File: notes.txt", "*** Move to: moved.txt");
    const full = executor(root, "yolo");
    const result = await full.run({ patch_text: text });
    assert.equal(result.success, false);
    assert.equal(full.requests.length, 1, "the secret prompt is shown");
    assert.equal(full.requests[0]!.optionsPolicy, "secret-read");
    assert.doesNotMatch(JSON.stringify(result), /sk-live-secret/u);
    await assert.rejects(stat(join(root, "moved.txt")));
  } finally {
    await cleanup();
  }
});

test("Edit deny rules match patch paths written with ./ or ..", async () => {
  const { root, cleanup } = await project();
  try {
    const rules: PermissionRuleset = { version: 1, deny: [{ toolName: "Edit", ruleContent: "a.txt" }] };
    for (const written of ["./a.txt", "sub/../a.txt"]) {
      const edits = executor(root, "edit", rules);
      const result = await edits.run({ patch_text: patch(`*** Update File: ${written}`, "@@", "-one", "+ONE") });
      assert.equal(result.success, false, `${written} is denied`);
    }
    assert.equal(await readFile(join(root, "a.txt"), "utf8"), "one\ntwo\nthree\n");
  } finally {
    await cleanup();
  }
});
