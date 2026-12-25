import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { extractKnowledgeCitations, knowledgeCitationInspectParamsSchema } from "../packages/shared/src/citation-check.js";
import { createKnowledgeService } from "../packages/services/src/knowledge/knowledgeService.js";
import { createKnowledgeStore } from "../packages/services/src/knowledge/knowledgeStore.js";
import { stampKnowledgeCitationEvidence } from "../packages/services/src/knowledge/knowledgeCitationEvidence.js";
import { completedToolPartMetadata } from "../apps/orvlet-cli/packages/core/src/runtime/methods/tool-part-metadata.js";
import { knowledgeSearchToolEntry } from "../apps/orvlet-cli/packages/core/src/tool/handlers/knowledge-search.js";
import { SqliteSessionStore } from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/sqlite-session-store.js";
import { checkSessionCitations } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/citation-check-operation.js";

async function fixture(t: test.TestContext, pdf = false) {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-knowledge-citation-"));
  const workspacePath = join(directory, "project");
  const globalPath = join(directory, pdf ? "manual.pdf" : "manual with spaces.md");
  await mkdir(workspacePath);
  await writeFile(globalPath, pdf ? "%PDF-1.4\nfixture" : "# Citation evidence\nA marmalade passage.\nLiteral <script>not executable</script>.");
  const bytes = await readFile(globalPath);
  const options = {
    store: createKnowledgeStore(join(directory, "knowledge")),
    credentials: { load: async () => null, save: async () => {}, delete: async () => {} },
    resolvePdfExtractor: async () => async () => ({ pageCount: 3, pages: [{ page: 3, text: "A marmalade passage.\nPDF indexed evidence.", method: "text" as const }] }),
  };
  let knowledge = createKnowledgeService(options);
  const workspace = { workspacePath, workspaceIdentity: "local:project" };
  const collection = await knowledge.createCollection({ workspace, scope: "global", name: "Manual", description: "" });
  await knowledge.addSources({ id: collection.id, paths: [globalPath] });
  await knowledge.whenIdle();
  const response = await stampKnowledgeCitationEvidence(await knowledge.searchForAgent({ workspace, query: "marmalade", limit: 2 }), workspace, (request) => knowledge.inspect(request));
  assert.equal(response.results.length, 1);
  assert.ok(response.results[0]?.evidence?.indexRevision);
  const output = await knowledgeSearchToolEntry.handler({ query: "marmalade" }, {
    sessionId: "ses_citation", abortSignal: new AbortController().signal,
    knowledgeSearchPort: { search: async () => response },
  } as never);
  const metadata = completedToolPartMetadata({ success: true, toolName: "KnowledgeSearch", output } as never);
  const dbPath = join(directory, "session.sqlite");
  let store = new SqliteSessionStore({ dbPath });
  await store.createSession({ id: "ses_citation", projectID: "project", slug: "citation", directory: workspacePath, workspaceID: workspace.workspaceIdentity, title: "Citation", version: "test" } as never);
  for (const [i, id, role] of [[1, "u1", "user"], [2, "a1", "assistant"], [3, "a2", "assistant"]] as const) {
    await store.saveMessage({ id, sessionID: "ses_citation", role, time: { created: i } } as never);
  }
  await store.savePart({ id: "tool1", messageID: "a1", sessionID: "ses_citation", type: "tool", tool: "KnowledgeSearch", callID: "call1", state: { status: "completed", input: { query: "marmalade" }, output: "Model-formatted output is not provenance", title: "KnowledgeSearch", metadata, time: { start: 1, end: 2 } } } as never);
  const hit = response.results[0]!;
  const answer = `See ${globalPath}, ${pdf ? "page 3, " : ""}lines ${hit.startLine}–${hit.endLine}.`;
  await store.savePart({ id: "answer", messageID: "a2", sessionID: "ses_citation", type: "text", text: answer } as never);
  const params = { workspace: { ...workspace, workspaceKey: workspace.workspaceIdentity }, sessionId: "ses_citation", messageId: "a2" };
  const context = () => ({ deps: { sessionStore: store }, requestClient: async (_method: string, raw: unknown) => {
    const request = knowledgeCitationInspectParamsSchema.parse(raw);
    return knowledge.inspect(request.request);
  } });
  const check = (extra = {}) => checkSessionCitations(context() as never, { ...params, ...extra });
  t.after(async () => { store.close(); knowledge.disposeAll(); await rm(directory, { recursive: true, force: true }); });
  return { directory, globalPath, bytes, workspace, collection, response, output, metadata, params, context, check,
    get store() { return store; }, get knowledge() { return knowledge; },
    async restart() { store.close(); knowledge.disposeAll(); store = new SqliteSessionStore({ dbPath }); knowledge = createKnowledgeService(options); },
  };
}

test("knowledge citation extraction handles literal paths, spaces, page and line ranges without treating bare [n] as evidence", () => {
  assert.deepEqual(extractKnowledgeCitations("See /docs/my manual.pdf, page 2, lines 3–5; `notes/my note.md`, line 7."), [
    { path: "/docs/my manual.pdf", page: 2, startLine: 3, endLine: 5 },
    { path: "notes/my note.md", startLine: 7, endLine: 7 },
  ]);
  assert.deepEqual(extractKnowledgeCitations("/docs/manual, revised.pdf, page 4, line 6"), [{ path: "/docs/manual, revised.pdf", page: 4, startLine: 6, endLine: 6 }]);
  assert.deepEqual(extractKnowledgeCitations("[1]; x.pdf, page 0, line 3; x.md, lines 9–2"), []);
});

test("actual source/index and structured tool provenance persist across both owners restarting", async (t) => {
  const f = await fixture(t);
  const first = await f.check();
  assert.deepEqual(first.counts, { verified: 1, changed: 0, notFound: 0 }, JSON.stringify(first));
  assert.equal(first.citations[0]?.knowledgeSource?.path, f.globalPath);
  assert.ok(first.answerRevision);
  await f.restart();
  const restarted = await f.check({ expectedRevision: first.answerRevision });
  assert.deepEqual(restarted.citations, first.citations);
  assert.deepEqual(await readFile(f.globalPath), f.bytes, "checking never changes source bytes");
  await f.store.savePart({ id: "answer", messageID: "a2", sessionID: "ses_citation", type: "text", text: "An edited answer." } as never);
  await assert.rejects(f.check({ expectedRevision: first.answerRevision }), /answer changed/u);
});

test("PDF index page/lines verify; a replaced index and a removed source refuse old evidence", async (t) => {
  const f = await fixture(t, true);
  const checked = await f.check();
  assert.equal(checked.citations[0]?.status, "verified");
  assert.equal(checked.citations[0]?.knowledgeSource?.page, 3);
  await writeFile(f.globalPath, "%PDF-1.4\nchanged fixture bytes");
  await f.knowledge.reindex({ id: f.collection.id }); await f.knowledge.whenIdle();
  assert.equal((await f.check()).citations[0]?.status, "changed");
  await f.knowledge.removeSource({ id: f.collection.id, path: f.globalPath });
  assert.notEqual((await f.check()).citations[0]?.status, "verified");
});

test("fabricated references, old or private metadata and other workspace identities cannot verify", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.check({ workspace: { workspacePath: f.workspace.workspacePath, workspaceKey: "remote:ssh:other", workspaceIdentity: "remote:ssh:other" } }), /does not belong/u);
  await f.store.savePart({ id: "tool1", messageID: "a1", sessionID: "ses_citation", type: "tool", tool: "KnowledgeSearch", callID: "call1", state: { status: "completed", input: {}, output: JSON.stringify(f.output), title: "KnowledgeSearch", metadata: {}, time: { start: 1, end: 2 } } } as never);
  assert.equal((await f.check()).citations[0]?.status, "not-found", "formatted or JSON output cannot invent structured provenance");
  await f.store.savePart({ id: "answer", messageID: "a2", sessionID: "ses_citation", type: "text", text: "/outside/fabricated.pdf, page 8, lines 1–3" } as never);
  assert.equal((await f.check()).citations[0]?.status, "not-found");
});

test("a turn edited during index inspection is refused instead of publishing stale badges", async (t) => {
  const f = await fixture(t);
  const context = f.context();
  const inspect = context.requestClient;
  context.requestClient = async (method, raw) => {
    const result = await inspect(method, raw);
    await f.store.savePart({ id: "answer", messageID: "a2", sessionID: "ses_citation", type: "text", text: "replaced during inspection" } as never);
    return result;
  };
  await assert.rejects(checkSessionCitations(context as never, f.params), /changed while/u);
});

test("search-to-inspection replacement cannot stamp evidence onto a different indexed source", async (t) => {
  const f = await fixture(t);
  const raw = await f.knowledge.searchForAgent({ workspace: f.workspace, query: "marmalade", limit: 1 });
  await writeFile(f.globalPath, "A different marmalade passage.");
  await f.knowledge.reindex({ id: f.collection.id }); await f.knowledge.whenIdle();
  const result = await stampKnowledgeCitationEvidence(raw, f.workspace, (request) => f.knowledge.inspect(request));
  assert.equal(result.results[0]?.evidence, undefined);
});

test("private tool rows and evidence from a prior user turn never verify a later answer", async (t) => {
  const f = await fixture(t);
  await f.store.saveMessage({ id: "a1", sessionID: "ses_citation", role: "assistant", time: { created: 2 }, semantics: { providerVisibility: "hidden", source: "composer_shell_private" } } as never);
  assert.equal((await f.check()).citations[0]?.status, "not-found");
  await f.store.saveMessage({ id: "a1", sessionID: "ses_citation", role: "assistant", time: { created: 2 } } as never);
  await f.store.saveMessage({ id: "u2", sessionID: "ses_citation", role: "user", time: { created: 4 } } as never);
  await f.store.saveMessage({ id: "a3", sessionID: "ses_citation", role: "assistant", time: { created: 5 } } as never);
  const hit = f.response.results[0]!;
  await f.store.savePart({ id: "answer3", messageID: "a3", sessionID: "ses_citation", type: "text", text: `${f.globalPath}, lines ${hit.startLine}–${hit.endLine}` } as never);
  assert.equal((await f.check({ messageId: "a3" })).citations[0]?.status, "not-found");
});

test("failed and cancelled tool calls do not contribute stored passage provenance", async (t) => {
  const f = await fixture(t);
  await f.store.savePart({ id: "tool1", messageID: "a1", sessionID: "ses_citation", type: "tool", tool: "KnowledgeSearch", callID: "call1", state: { status: "error", input: {}, error: "cancelled", metadata: f.metadata, time: { start: 1, end: 2 } } } as never);
  assert.equal((await f.check()).citations[0]?.status, "not-found");
});
