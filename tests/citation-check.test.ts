// Run with: pnpm exec tsx --test tests/citation-check.test.ts
// Citation check (specs/citation-check.md): extraction, judging, and the runtime operation over a
// scratch workspace with an in-memory session store.
import "./helpers/scratch-process-home.ts";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import {
  describeCitationCounts,
  extractCitations,
  findQuote,
  findReferences,
  judgeCitation,
  type CitationFile,
} from "../packages/shared/src/citation-check.ts";
import { checkSessionCitations } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/citation-check-operation.ts";

test("references: line forms, links, ranges; URLs, times and bare paths are not references", () => {
  assert.deepEqual(findReferences("See src/app.ts:42 and lib/io.ts:10-14, also util.ts#L7 and a/b.md#L3-L5."), [
    { path: "src/app.ts", line: 42 },
    { path: "lib/io.ts", line: 10, endLine: 14 },
    { path: "util.ts", line: 7 },
    { path: "a/b.md", line: 3, endLine: 5 },
  ]);
  assert.deepEqual(findReferences("[the parser](src/parse.ts#L20) at src/x.ts:9:4"), [
    { path: "src/parse.ts", line: 20 },
    { path: "src/x.ts", line: 9 },
  ]);
  assert.deepEqual(findReferences("Open https://example.com/src/app.ts:42 at 12:30 in README or src/app.ts"), []);
  assert.deepEqual(findReferences("lines src/a.ts:20-10"), [{ path: "src/a.ts", line: 10, endLine: 20 }]);
  assert.deepEqual(findReferences("/abs/path/file.ts:3"), [{ path: "/abs/path/file.ts", line: 3 }]);
  assert.deepEqual(findReferences("~/secret/file.ts:3"), []);
});

test("quotes: info strings, the preceding line, inline spans, unattached blocks and skipped languages", () => {
  const answer = [
    "The handler is in src/app.ts:3:",
    "```ts",
    "export function handle() {",
    "  return 1;",
    "}",
    "```",
    "",
    "```12:13:lib/io.ts",
    "const value = read();",
    "```",
    "In lib/io.ts:5 the call `write(value, { flush: true })` flushes.",
    "Run it:",
    "```bash",
    "pnpm test --filter something",
    "```",
    "Somewhere there is:",
    "```",
    "const unattached = true;",
    "```",
  ].join("\n");
  const { citations, truncated } = extractCitations(answer);
  assert.equal(truncated, false);
  assert.deepEqual(
    citations.map((citation) => [citation.kind, citation.reference?.path ?? null, citation.reference?.line ?? null]),
    [
      ["quote", "src/app.ts", 3],
      ["quote", "lib/io.ts", 12],
      ["quote", "lib/io.ts", 5],
      ["quote", null, null],
    ],
  );
  assert.equal((citations[2] as { quote: string }).quote, "write(value, { flush: true })");
  const many = Array.from({ length: 70 }, (_, index) => `f${index}.ts:1`).join("\n");
  const limited = extractCitations(many);
  assert.equal(limited.citations.length, 64);
  assert.equal(limited.truncated, true);

  // Per specs/citation-check.md: an illustrative fenced code block in an answer with zero
  // file references is NOT a citation and must not produce a false "Quoted code not found" warning.
  const illustrativeOnly = [
    "Here is an example function you can add:",
    "```ts",
    "export function greet(name: string) {",
    "  return `Hello, ${name}`;",
    "}",
    "```",
  ].join("\n");
  assert.deepEqual(extractCitations(illustrativeOnly), { citations: [], truncated: false });
});

test("quote matching ignores indentation and allows elisions; partial first and last lines", () => {
  const lines = ["function a() {", "    const x = 1;", "    const y = 2;", "    return x + y;", "}", "", "const z = 3;"];
  assert.deepEqual(findQuote(lines, "const x = 1;\nconst y = 2;"), [2]);
  assert.deepEqual(findQuote(lines, "const x = 1;\n// ...\nreturn x + y;"), [2]);
  assert.deepEqual(findQuote(lines, "x = 1;\n    const y ="), [2]);
  assert.deepEqual(findQuote(lines, "const q = 9;"), []);
});

test("judging covers every row of the spec table", () => {
  const file: CitationFile = { ok: true, resolvedPath: "src/a.ts", lines: Array.from({ length: 30 }, (_, index) => `line ${index + 1};`) };
  file.lines[19] = "const special = compute(value);";
  const files = {
    get: (path: string): CitationFile | undefined =>
      path === "src/a.ts" ? file : path === ".env" ? { ok: false, detail: "Not checked: the file may contain secrets." } : undefined,
    referenced: () => [file as CitationFile & { ok: true }],
  };
  const judge = (answerCitation: Parameters<typeof judgeCitation>[1]) => judgeCitation("c1", answerCitation, files);
  assert.equal(judge({ kind: "reference", reference: { path: "missing.ts", line: 1 } }).status, "not-found");
  assert.equal(judge({ kind: "reference", reference: { path: ".env", line: 1 } }).detail, "Not checked: the file may contain secrets.");
  const verified = judge({ kind: "reference", reference: { path: "src/a.ts", line: 10, endLine: 12 } });
  assert.equal(verified.status, "verified");
  assert.equal(verified.detail, "Lines 10-12 exist (the file has 30 lines).");
  const past = judge({ kind: "reference", reference: { path: "src/a.ts", line: 31 } });
  assert.deepEqual([past.status, past.detail], ["changed", "The file has only 30 lines."]);
  const near = judge({ kind: "quote", reference: { path: "src/a.ts", line: 18 }, quote: "const special = compute(value);" });
  assert.deepEqual([near.status, near.actualLine], ["verified", 20]);
  const moved = judge({ kind: "quote", reference: { path: "src/a.ts", line: 2 }, quote: "const special = compute(value);" });
  assert.deepEqual([moved.status, moved.detail, moved.actualLine], ["changed", "The quoted code is now at line 20.", 20]);
  const gone = judge({ kind: "quote", reference: { path: "src/a.ts", line: 2 }, quote: "const removed = true;" });
  assert.deepEqual([gone.status, gone.detail], ["changed", "The file no longer contains the quoted code."]);
  const free = judge({ kind: "quote", quote: "const special = compute(value);" });
  assert.deepEqual([free.status, free.detail], ["verified", "Found in src/a.ts at line 20."]);
  const freeMissing = judge({ kind: "quote", quote: "const nothing = here;" });
  assert.equal(freeMissing.status, "not-found");
  assert.equal(describeCitationCounts({ verified: 3, changed: 1, notFound: 1 }), "3 verified · 1 changed · 1 not found");
});

// ---------------------------------------------------------------------------------------------
// The runtime operation
// ---------------------------------------------------------------------------------------------

let root: string;
let workspace: string;
let outside: string;

before(async () => {
  root = await mkdtemp(join(tmpdir(), "orvlet-citations-"));
  workspace = join(root, "project");
  outside = join(root, "outside");
  await mkdir(join(workspace, "src"), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(workspace, "src", "app.ts"), "import x from 'y';\n\nexport function handle() {\n  return 1;\n}\n");
  await writeFile(join(workspace, ".env"), "TOKEN=do-not-read\n");
  await writeFile(join(workspace, "blob.bin"), Buffer.from([1, 2, 0, 3, 4]));
  await writeFile(join(outside, "secret.ts"), "outside\n");
  await symlink(join(outside, "secret.ts"), join(workspace, "src", "link.ts"));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

type StoredMessage = { info: Record<string, unknown>; parts: Array<Record<string, unknown>> };

function store(session: Record<string, unknown> | null, messages: StoredMessage[]) {
  return {
    getSession: async () => session,
    messages: async () => messages,
  };
}

function assistant(id: string, text: string): StoredMessage {
  return { info: { id, role: "assistant" }, parts: [{ type: "text", text }] };
}

function workspaceRef(key = workspace) {
  return { workspacePath: workspace, workspaceKey: key };
}

test("the operation checks the last answer against the project's own files, safely", async () => {
  const answer = [
    "The handler is src/app.ts:3:",
    "```ts",
    "export function handle() {",
    "```",
    "Also ../outside/secret.ts:1, " + join(outside, "secret.ts") + ":1, src/link.ts:1, .env:1, blob.bin:1 and src/app.ts:99.",
  ].join("\n");
  const context = { deps: { sessionStore: store({ id: "s1", directory: workspace }, [assistant("m1", answer)]) } };
  const result = await checkSessionCitations(context as never, { workspace: workspaceRef(), sessionId: "s1" }, () => 42);
  assert.equal(result.messageId, "m1");
  assert.equal(result.checkedAt, 42);
  const byPath = new Map(result.citations.map((item) => [item.path, item]));
  const quoted = result.citations.find((item) => item.path === "src/app.ts" && item.line === 3);
  assert.deepEqual([quoted?.kind, quoted?.status, quoted?.resolvedPath, quoted?.actualLine], ["quote", "verified", "src/app.ts", 3]);
  assert.equal(byPath.get("../outside/secret.ts")?.status, "not-found", "a relative path cannot leave the project");
  assert.equal(byPath.get(join(outside, "secret.ts"))?.status, "not-found", "an absolute path outside is refused");
  assert.equal(byPath.get("src/link.ts")?.status, "not-found", "a link leaving the project is treated as missing");
  assert.equal(byPath.get(".env")?.detail, "Not checked: the file may contain secrets.");
  assert.equal(byPath.get("blob.bin")?.detail, "Not a text file.");
  const beyond = result.citations.find((item) => item.line === 99);
  assert.equal(beyond?.status, "changed");
  assert.deepEqual(result.counts, { verified: 1, changed: 1, notFound: 5 });
  assert.ok(!JSON.stringify(result).includes("do-not-read"), "no secret content leaks");
  assert.ok(!JSON.stringify(result).includes("outside\\n"), "no outside content leaks");
});

test("a session of another workspace is refused; private rows are never read", async () => {
  const other = { deps: { sessionStore: store({ id: "s2", directory: "/elsewhere", workspaceID: "remote:ssh:box:/p" }, [assistant("m1", "src/app.ts:1")]) } };
  await assert.rejects(
    checkSessionCitations(other as never, { workspace: workspaceRef(), sessionId: "s2" }),
    /does not belong to this project/u,
  );
  // Same path, different identity: still refused.
  const samePath = { deps: { sessionStore: store({ id: "s3", directory: workspace, workspaceID: "remote:ssh:box:" + workspace }, [assistant("m1", "src/app.ts:1")]) } };
  await assert.rejects(checkSessionCitations(samePath as never, { workspace: workspaceRef(), sessionId: "s3" }), /does not belong/u);

  const privateRow: StoredMessage = {
    info: { id: "m9", role: "assistant", semantics: { providerVisibility: "hidden", source: "composer_shell_private" } },
    parts: [{ type: "text", text: "src/app.ts:1 private output" }],
  };
  const context = { deps: { sessionStore: store({ id: "s4", directory: workspace }, [assistant("m1", "Nothing cited here."), privateRow]) } };
  const result = await checkSessionCitations(context as never, { workspace: workspaceRef(), sessionId: "s4" });
  assert.equal(result.messageId, "m1", "the private row is skipped");
  assert.equal(result.citations.length, 0);
  await assert.rejects(checkSessionCitations(context as never, { workspace: workspaceRef(), sessionId: "s4", messageId: "m9" }), /not found/u);
});

test("answerText selects the answer that contains it; a user message cannot be checked", async () => {
  const messages: StoredMessage[] = [
    assistant("m1", "First: src/app.ts:1"),
    { info: { id: "u1", role: "user" }, parts: [{ type: "text", text: "src/app.ts:2" }] },
    assistant("m2", "Second: src/app.ts:3"),
  ];
  const context = { deps: { sessionStore: store({ id: "s5", directory: workspace }, messages) } };
  const first = await checkSessionCitations(context as never, { workspace: workspaceRef(), sessionId: "s5", answerText: "First: src/app.ts:1" });
  assert.equal(first.messageId, "m1");
  await assert.rejects(checkSessionCitations(context as never, { workspace: workspaceRef(), sessionId: "s5", answerText: "not in the task" }), /not found/u);
  await assert.rejects(checkSessionCitations(context as never, { workspace: workspaceRef(), sessionId: "s5", messageId: "u1" }), /Only an assistant answer/u);
});

test("duplicate answer text needs a stored message identity, and a stale rendered answer is refused", async () => {
  const messages = [assistant("m1", "Same src/app.ts:1"), assistant("m2", "Same src/app.ts:1")];
  const context = { deps: { sessionStore: store({ id: "s6", directory: workspace }, messages) } };
  await assert.rejects(checkSessionCitations(context as never, { workspace: workspaceRef(), sessionId: "s6", answerText: "Same src/app.ts:1" }), /ambiguous/u);
  const result = await checkSessionCitations(context as never, { workspace: workspaceRef(), sessionId: "s6", messageId: "m1", answerText: "Same src/app.ts:1" });
  assert.equal(result.messageId, "m1");
  await assert.rejects(checkSessionCitations(context as never, { workspace: workspaceRef(), sessionId: "s6", messageId: "m1", answerText: "Old answer src/app.ts:2" }), /answer changed/u);
});
