// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/hashline-edit.test.ts
// Hashline edits (specs/hashline-edits.md): the hash and the Read display, anchor resolution
// (exact, moved through the snapshot, changed or removed line rejected, ambiguous and not found
// without a snapshot), actions, overlap, all-or-nothing, CRLF, copied prefixes, containment,
// secret files, the edit permission and the offer by edit format.
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CollaborationMode, PermissionBrokerRequest, PermissionRuleset, SessionId } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { createAnchorResolver, formatHashlines, hashLine, parseAnchor } from "../src/tool/hashline.ts";
import { hashlineEditToolEntry } from "../src/tool/handlers/hashline-edit.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { selectPromptProfileTools } from "../src/tool/prompt-profile-tools.ts";
import { PermissionService } from "../src/permission/service.ts";
import { classifyApprovalReviewerHardLimit } from "../src/permission/reviewer/hard-limits.ts";
import { getFileMutationCheckpointCandidate } from "../src/runtime/helpers/rewind.ts";
import type { ToolExecutionContext, ToolHandlerFailure } from "../src/tool/types.ts";

const LINES = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`);
const anchor = (lines: readonly string[], line: number) => `${line}:${hashLine(lines[line - 1]!)}`;

async function project(content = `${LINES.join("\n")}\n`) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-hashline-")));
  await writeFile(join(root, "a.txt"), content);
  return { root, file: join(root, "a.txt"), cleanup: () => rm(root, { recursive: true, force: true }) };
}

function context(root: string, hashline = true): ToolExecutionContext {
  return {
    toolCallId: "call",
    traceId: "trace" as never,
    abortSignal: new AbortController().signal,
    fileSystemPort: new NodeFileSystemAdapter(),
    readFileState: new Map(),
    workingDirectory: root,
    workspaceRoot: root,
    sessionId: "session" as never,
    ...(hashline ? { model: { properties: { editFormat: "hashline" } } as never } : {}),
  };
}

const isFailure = (value: unknown): value is ToolHandlerFailure =>
  typeof value === "object" && value !== null && (value as { result?: unknown }).result === false;

const edit = (ctx: ToolExecutionContext, edits: unknown[], file_path = "a.txt") => hashlineEditToolEntry.handler({ file_path, edits }, ctx);

test("the hash is three base-36 characters and whitespace counts", () => {
  assert.match(hashLine("const x = 1;"), /^[0-9a-z]{3}$/u);
  assert.equal(hashLine("abc"), hashLine("abc"));
  assert.notEqual(hashLine("  return x;"), hashLine("return x;"));
  assert.equal(formatHashlines("a\nb", 7), `7:${hashLine("a")}|a\n8:${hashLine("b")}|b`);
  assert.deepEqual(parseAnchor(" 12:k3f "), { line: 12, hash: "k3f", text: "12:k3f" });
  assert.equal(parseAnchor("0:abc"), null);
  assert.equal(parseAnchor("12:K3F"), null);
});

test("Read shows the hashline display only for models set to hashline edits", async () => {
  const { root, file, cleanup } = await project();
  try {
    const hashlineRead = await readToolEntry.handler({ file_path: file }, context(root));
    const text = readToolEntry.formatModelContent!(hashlineRead) as string;
    assert.ok(text.startsWith(`1:${hashLine("line 1")}|line 1\n2:${hashLine("line 2")}|line 2`), text.slice(0, 80));
    const partial = readToolEntry.formatModelContent!(await readToolEntry.handler({ file_path: file, offset: 5, limit: 2 }, context(root))) as string;
    assert.equal(partial, `5:${hashLine("line 5")}|line 5\n6:${hashLine("line 6")}|line 6`);
    const plain = readToolEntry.formatModelContent!(await readToolEntry.handler({ file_path: file }, context(root, false))) as string;
    assert.ok(plain.startsWith("1\tline 1"));
  } finally {
    await cleanup();
  }
});

test("anchor resolution: exact, moved through the snapshot, changed rejected, fallback search", () => {
  const snapshot = { lines: LINES, startLine: 1 };
  const moved = ["new a", "new b", ...LINES];
  const resolveMoved = createAnchorResolver(moved, [snapshot]);
  assert.deepEqual(resolveMoved(parseAnchor(anchor(LINES, 5))!), { ok: true, line: 7, moved: true });
  const changed = [...LINES];
  changed[4] = "line 5 edited";
  const resolveChanged = createAnchorResolver(changed, [snapshot]);
  const rejected = resolveChanged(parseAnchor(anchor(LINES, 5))!);
  assert.equal(rejected.ok, false);
  assert.equal(!rejected.ok && rejected.reason, "changed");
  const removed = LINES.filter((_, index) => index !== 4);
  assert.equal(createAnchorResolver(removed, [snapshot])(parseAnchor(anchor(LINES, 5))!).ok, false);
  // Without a snapshot the nearest line with the hash is used; equal distances are ambiguous.
  assert.deepEqual(createAnchorResolver(moved, [])(parseAnchor(anchor(LINES, 5))!), { ok: true, line: 7, moved: true });
  const ambiguous = createAnchorResolver(["a", "}", "x", "}"], [])(parseAnchor(`3:${hashLine("}")}`)!);
  assert.equal(!ambiguous.ok && ambiguous.reason, "ambiguous");
  assert.equal(!createAnchorResolver(LINES, [])(parseAnchor("3:zzz")!).ok && "not-found", "not-found");
});

test("replace, delete and inserts apply together, with the file as read", async () => {
  const { root, file, cleanup } = await project();
  try {
    const ctx = context(root);
    await readToolEntry.handler({ file_path: file }, ctx);
    const output = (await edit(ctx, [
      { action: "replace", anchor: anchor(LINES, 2), end_anchor: anchor(LINES, 3), content: "TWO-THREE" },
      { action: "delete", anchor: anchor(LINES, 5) },
      { action: "insert_before", anchor: anchor(LINES, 1), content: "header" },
      { action: "insert_after", anchor: anchor(LINES, 12), content: "footer 1\nfooter 2" },
    ])) as Record<string, unknown>;
    assert.equal(isFailure(output), false, JSON.stringify(output));
    const expected = ["header", "line 1", "TWO-THREE", "line 4", "line 6", "line 7", "line 8", "line 9", "line 10", "line 11", "line 12", "footer 1", "footer 2"];
    assert.equal(await readFile(file, "utf8"), `${expected.join("\n")}\n`);
    assert.equal(output.appliedEdits, 4);
    assert.ok(getFileMutationCheckpointCandidate(output), "a checkpoint candidate like Edit");
    const text = hashlineEditToolEntry.formatModelContent!(output) as string;
    assert.match(text, /^Applied 4 edit\(s\) to a\.txt\./u);
    assert.match(text, new RegExp(`3:${hashLine("TWO-THREE")}\\|TWO-THREE`, "u"));
  } finally {
    await cleanup();
  }
});

test("measured: an edit applies after unrelated lines shifted it, and is rejected when its line changed", async () => {
  const { root, file, cleanup } = await project();
  try {
    const ctx = context(root);
    await readToolEntry.handler({ file_path: file }, ctx);
    // Another writer inserts three lines at the top: every line number shifts by 3.
    await writeFile(file, `x\ny\nz\n${LINES.join("\n")}\n`);
    const output = (await edit(ctx, [{ action: "replace", anchor: anchor(LINES, 8), content: "EIGHT" }])) as Record<string, unknown>;
    assert.equal(isFailure(output), false, JSON.stringify(output));
    const now = (await readFile(file, "utf8")).split("\n");
    assert.equal(now[10], "EIGHT", "line 8 of the read is line 11 now");
    assert.equal(now[7], "line 5", "no other line changed");
    assert.deepEqual(output.movedAnchors, [`${anchor(LINES, 8)} → 11`]);

    // Another writer changes the line the next edit anchors: rejected, nothing written.
    await writeFile(file, (await readFile(file, "utf8")).replace("line 9\n", "line 9 by someone else\n"));
    const before = await readFile(file, "utf8");
    const rejected = await edit(ctx, [
      { action: "replace", anchor: anchor(LINES, 3), content: "THREE" },
      { action: "replace", anchor: anchor(LINES, 9), content: "NINE" },
    ]);
    assert.equal(isFailure(rejected), true);
    assert.match((rejected as ToolHandlerFailure).message, /No change was made to a\.txt\.\nEdit 2: Line 9:[0-9a-z]{3} changed or was removed since you read it\./u);
    assert.match((rejected as ToolHandlerFailure).message, /Current lines near 9:/u);
    assert.equal(await readFile(file, "utf8"), before, "all or nothing");
  } finally {
    await cleanup();
  }
});

test("invalid edits are refused before anything is read", async () => {
  const { root, cleanup } = await project();
  try {
    const ctx = context(root);
    const copied = await edit(ctx, [{ action: "replace", anchor: anchor(LINES, 1), content: `1:${hashLine("x")}|x` }]);
    assert.match((copied as ToolHandlerFailure).message, /repeats a "<line>:<hash>\|" prefix/u);
    const missing = await edit(ctx, [{ action: "replace", anchor: anchor(LINES, 1) }]);
    assert.match((missing as ToolHandlerFailure).message, /replace needs content/u);
    const overlap = await edit(ctx, [
      { action: "replace", anchor: anchor(LINES, 2), end_anchor: anchor(LINES, 4), content: "a" },
      { action: "delete", anchor: anchor(LINES, 3) },
    ]);
    assert.match((overlap as ToolHandlerFailure).message, /Edits 1 and 2 overlap/u);
    const backwards = await edit(ctx, [{ action: "delete", anchor: anchor(LINES, 4), end_anchor: anchor(LINES, 2) }]);
    assert.match((backwards as ToolHandlerFailure).message, /is before anchor/u);
  } finally {
    await cleanup();
  }
});

test("CRLF files keep their line endings", async () => {
  const { root, file, cleanup } = await project("a\r\nb\r\nc\r\n");
  try {
    const output = await edit(context(root), [{ action: "replace", anchor: `2:${hashLine("b")}`, content: "B" }]);
    assert.equal(isFailure(output), false, JSON.stringify(output));
    assert.equal(await readFile(file, "utf8"), "a\r\nB\r\nc\r\n");
  } finally {
    await cleanup();
  }
});

test("a path outside the workspace is refused, also through a symbolic link", async () => {
  const { root, cleanup } = await project();
  const outside = await realpath(await mkdtemp(join(tmpdir(), "orvlet-hashline-outside-")));
  try {
    await writeFile(join(outside, "o.txt"), "o\n");
    await symlink(join(outside, "o.txt"), join(root, "link.txt"));
    const direct = await edit(context(root), [{ action: "delete", anchor: `1:${hashLine("o")}` }], join(outside, "o.txt"));
    assert.match((direct as ToolHandlerFailure).message, /outside the workspace/u);
    const linked = await edit(context(root), [{ action: "delete", anchor: `1:${hashLine("o")}` }], "link.txt");
    assert.match((linked as ToolHandlerFailure).message, /outside the workspace/u);
    assert.equal(await readFile(join(outside, "o.txt"), "utf8"), "o\n");
  } finally {
    await cleanup();
    await rm(outside, { recursive: true, force: true });
  }
});

function executor(root: string, mode: CollaborationMode, rules: PermissionRuleset | null = null) {
  const registry = createToolRegistry();
  registry.register(hashlineEditToolEntry);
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
  return { requests, run: (input: unknown) => instance.execute({ id: `call_${requests.length}`, name: "HashlineEdit", input }) };
}

test("edit permission: Accept edits allows, build asks, plan refuses, secret files ask even in Full access, Edit rules apply", async () => {
  const { root, file, cleanup } = await project();
  try {
    const input = { file_path: "a.txt", edits: [{ action: "replace", anchor: anchor(LINES, 1), content: "ONE" }] };
    const edits = executor(root, "edit");
    assert.equal((await edits.run(input)).success, true);
    assert.equal(edits.requests.length, 0);
    assert.equal((await readFile(file, "utf8")).split("\n")[0], "ONE");
    const build = executor(root, "build");
    assert.equal((await build.run({ ...input, edits: [{ action: "delete", anchor: `1:${hashLine("ONE")}` }] })).success, false);
    assert.equal(build.requests.length, 1);
    const plan = executor(root, "plan");
    assert.equal((await plan.run(input)).success, false);
    await writeFile(join(root, ".env"), "TOKEN=x\n");
    const full = executor(root, "yolo");
    const secret = await full.run({ file_path: ".env", edits: [{ action: "delete", anchor: `1:${hashLine("TOKEN=x")}` }] });
    assert.equal(secret.success, false);
    assert.equal(full.requests[0]?.optionsPolicy, "secret-read");
    assert.equal(await readFile(join(root, ".env"), "utf8"), "TOKEN=x\n");
    const denied = executor(root, "edit", { version: 1, deny: [{ toolName: "Edit", ruleContent: "a.txt" }] });
    const deniedResult = await denied.run({ ...input, edits: [{ action: "delete", anchor: `1:${hashLine("ONE")}` }] });
    assert.equal(deniedResult.success, false, JSON.stringify(deniedResult));
    assert.equal((await readFile(file, "utf8")).split("\n")[0], "ONE", "an Edit deny rule covers HashlineEdit");
  } finally {
    await cleanup();
  }
});

test("the approval reviewer checks the path like Edit", () => {
  const facts = (file_path: string) =>
    ({ toolName: "HashlineEdit", input: { file_path, edits: [] }, workingDirectory: "/repo", workspaceRoot: "/repo" }) as never;
  assert.equal(classifyApprovalReviewerHardLimit(facts("/etc/hosts")).limited, true);
  assert.equal(classifyApprovalReviewerHardLimit(facts("/repo/src/a.ts")).limited, false);
});

test("offered in every profile only when the model is set to hashline edits", () => {
  const tools = [{ name: "Bash" }, { name: "Edit" }, { name: "Read" }, { name: "HashlineEdit" }] as never[];
  for (const profile of ["full", "compact", "minimal"] as const) {
    const on = selectPromptProfileTools(tools, { profile, planEnabled: false, offerHashlineEdit: true }).map((tool: { name: string }) => tool.name);
    assert.ok(on.includes("HashlineEdit"), profile);
    assert.ok(on.includes("Edit"), profile);
    const off = selectPromptProfileTools(tools, { profile, planEnabled: false }).map((tool: { name: string }) => tool.name);
    assert.ok(!off.includes("HashlineEdit"), profile);
  }
});
