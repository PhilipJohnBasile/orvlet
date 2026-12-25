// Row 1483 (specs/knowledge-mac-sources.md): permission-aware search across this Mac's sources
// through the real knowledge service on a temporary data folder. Notes, Mail and Calendar come
// from a fake helper that speaks the real helper's MCP protocol (tests/fixtures/
// apple-data-mac-sources-helper.mjs); files come from a real knowledge collection.
// Run: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/knowledgeMacSources.test.ts
import assert from "node:assert/strict";
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { KnowledgeMacSourceKind } from "@orvlet/shared";
import { createKnowledgeService } from "../src/knowledge/knowledgeService.js";
import { createKnowledgeStore } from "../src/knowledge/knowledgeStore.js";
import { createKnowledgeMacSources, macSourceItemPath, type MacSourcesAccess } from "../src/knowledge/knowledgeMacSources.js";
import { detectKnowledgeConflicts, passageFacts } from "../src/knowledge/knowledgeEvidenceConflicts.js";
import { createAppleDataMcpClient, type AppleDataMcpClient } from "../src/apple-connectors/appleDataMcpClient.js";
import { createAutomationAppleMailSource } from "../src/session/automationAppleMailSource.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const HELPER_SOURCE = join(repoRoot, "tests/fixtures/apple-data-mac-sources-helper.mjs");

const FIXTURE = {
  notes: [
    { id: "x-coredata://N/ICNote/p1", title: "Team offsite", folder: "Work", modified: "2026-10-01T09:00:00Z", text: "Team offsite\nVenue: Lisbon. Date: 2026-11-05. Budget $4,000." },
    { id: "x-coredata://N/ICNote/p2", title: "Groceries", folder: "Home", modified: "2026-10-15T18:00:00Z", text: "Groceries\nMilk, eggs, coffee" },
  ],
  mail: [
    {
      id: "77",
      subject: "Re: Team offsite",
      sender: "Dana <dana@example.com>",
      date: "2026-10-12T09:30:00Z",
      mailbox: "INBOX",
      read: true,
      body: "Update: the team offsite moved to Porto on 2026-11-12. Budget is now $5,500.",
    },
  ],
  events: [
    { id: "E1", title: "Team offsite", start: "2026-11-12T09:00:00-04:00", end: "2026-11-12T17:00:00-04:00", all_day: false, calendar: "Work", location: "Porto", notes: "Bring laptops" },
  ],
};

async function tempDir(t: test.TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(process.env.ORVLET_TEST_TMP_DIR ?? tmpdir(), `orvlet-mac-${prefix}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function fakeHelper(t: test.TestContext, fixture: object = FIXTURE): Promise<{ path: string; calls: () => Promise<Array<Record<string, unknown>>>; setFixture: (next: object) => Promise<void> }> {
  const dir = await tempDir(t, "helper");
  const path = join(dir, "orvlet-apple-data");
  await copyFile(HELPER_SOURCE, path);
  await chmod(path, 0o755);
  const setFixture = (next: object) => writeFile(`${path}.fixture.json`, JSON.stringify(next));
  await setFixture(fixture);
  return {
    path,
    setFixture,
    calls: async () =>
      (await readFile(`${path}.calls.jsonl`, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

function memoryCredentials() {
  const values = new Map<string, string>();
  return { load: async (key: string) => values.get(key) ?? null, save: async (key: string, value: string) => void values.set(key, value), delete: async (key: string) => void values.delete(key) };
}

async function setup(t: test.TestContext, options: { connectors?: () => readonly string[]; createClient?: MacSourcesAccess["createClient"]; fixture?: object } = {}) {
  const data = await tempDir(t, "data");
  const helper = await fakeHelper(t, options.fixture);
  const connectors = options.connectors ?? (() => ["calendar", "notes", "mail"]);
  const service = createKnowledgeService({
    store: createKnowledgeStore(join(data, "knowledge")),
    credentials: memoryCredentials(),
    fetch: (async () => {
      throw new Error("no network in tests");
    }) as typeof fetch,
    resolvePdfExtractor: async () => undefined,
    macSources: { resolve: async () => ({ connectors: connectors(), helperPath: helper.path }), ...(options.createClient ? { createClient: options.createClient } : {}) },
  });
  t.after(() => service.disposeAll());
  const project = await tempDir(t, "project");
  const workspace = { workspacePath: project };
  return { service, data, helper, workspace, project };
}

async function enrollAll(service: Awaited<ReturnType<typeof setup>>["service"], workspace: { workspacePath: string }, kinds: KnowledgeMacSourceKind[] = ["notes", "mail", "calendar"]) {
  for (const kind of kinds) await service.enrollMacSource({ workspace, kind });
  await service.whenIdle();
}

test("row 1483: enrolment needs the connector; one search spans files, Notes, Mail and Calendar with exact snippets and dates", async (t) => {
  let connectors: readonly string[] = ["notes", "mail"];
  const { service, data, helper, workspace, project } = await setup(t, { connectors: () => connectors });
  await assert.rejects(service.enrollMacSource({ workspace, kind: "calendar" }), /Turn on Calendar in Settings → Connectors first/u);
  connectors = ["notes", "mail", "calendar"];

  const docs = join(project, "docs");
  await mkdir(docs);
  await writeFile(join(docs, "offsite-plan.md"), "# Team offsite\nThe team offsite is in Lisbon on 2026-11-05.\n");
  await utimes(join(docs, "offsite-plan.md"), new Date("2026-09-20T12:00:00Z"), new Date("2026-09-20T12:00:00Z"));
  const collection = await service.createCollection({ workspace, name: "Plans", description: "Project plans", scope: "workspace" });
  await service.addSources({ id: collection.id, paths: [docs] });
  await enrollAll(service, workspace);

  const listing = await service.listMacSources({ workspace });
  assert.equal(listing.available, true);
  assert.deepEqual(listing.sources.map((source) => [source.kind, source.state, source.items]), [["notes", "ready", 2], ["mail", "ready", 1], ["calendar", "ready", 1]]);
  for (const kind of ["notes", "mail", "calendar"]) await access(join(data, "knowledge", "mac-sources", `${kind}.json`));
  const calls = await helper.calls();
  assert.deepEqual([...new Set(calls.map((call) => call.tool).filter(Boolean))].sort(), ["calendar_list_events", "mail_read", "mail_search", "notes_read", "notes_search"], "only read-only tools are called");
  assert.ok(calls.every((call) => call.command !== "request"), "nothing asks for a permission");
  assert.ok(calls.filter((call) => call.command === "mcp").every((call) => (call.connectors as string[]).length === 1), "each refresh starts the helper with its own connector only");

  const response = await service.searchForAgent({ workspace, query: "team offsite date budget", limit: 8 });
  const byKind = new Map(response.results.map((result) => [result.source?.kind, result]));
  assert.deepEqual([...byKind.keys()].sort(), ["calendar", "file", "mail", "notes"], JSON.stringify(response.results.map((result) => result.source)));
  assert.deepEqual(response.macSources, ["notes", "mail", "calendar"]);
  const note = byKind.get("notes")!;
  assert.equal(note.path, macSourceItemPath("notes", "x-coredata://N/ICNote/p1"));
  assert.match(note.path, /^mac\/notes\/[0-9a-f]{12}$/u);
  assert.equal(note.text, "Team offsite\nTeam offsite\nVenue: Lisbon. Date: 2026-11-05. Budget $4,000.", "the snippet is the item's text verbatim");
  assert.deepEqual(note.source, { kind: "notes", title: "Team offsite", date: "2026-10-01T09:00:00Z", dateKind: "modified", detail: "Work" });
  const mail = byKind.get("mail")!;
  assert.deepEqual(mail.source, { kind: "mail", title: "Re: Team offsite", date: "2026-10-12T09:30:00Z", dateKind: "received", detail: "Dana <dana@example.com>" });
  assert.match(mail.text, /moved to Porto on 2026-11-12/u);
  assert.equal(byKind.get("calendar")!.source?.dateKind, "starts");
  assert.deepEqual(byKind.get("file")!.source, { kind: "file", date: "2026-09-20T12:00:00.000Z", dateKind: "modified" });

  const conflict = response.conflicts?.[0];
  assert.ok(conflict, "the note and the mail disagree about the offsite");
  assert.equal(conflict.subject.toLowerCase(), "team offsite");
  const mailPosition = response.results.indexOf(mail) + 1;
  assert.equal(conflict.newest, mailPosition, "the most recently received or modified source is named newest");
  assert.ok(conflict.results.includes(response.results.indexOf(note) + 1));
  assert.ok(conflict.differences.some((difference) => /"2026-11-12"/u.test(difference)) && conflict.differences.some((difference) => /"2026-11-05"/u.test(difference)), conflict.differences.join(" | "));

  const named = await service.searchForAgent({ workspace, query: "milk", collection: "Notes on this Mac", limit: 4 });
  assert.deepEqual(named.results.map((result) => result.source?.title), ["Groceries"]);
  const contribution = await service.composeForAgent(workspace);
  assert.match(contribution ?? "", /- Notes on this Mac:/u);
  assert.match(contribution ?? "", /- Mail on this Mac:/u);
});

test("row 1483: revocation deletes the index and the source never returns; connector off does the same", async (t) => {
  let connectors: readonly string[] = ["notes", "mail", "calendar"];
  const { service, data, workspace } = await setup(t, { connectors: () => connectors });
  await enrollAll(service, workspace);
  assert.ok((await service.searchForAgent({ workspace, query: "porto", limit: 8 })).results.some((result) => result.source?.kind === "mail"));

  await service.revokeMacSource({ workspace, kind: "mail" });
  await assert.rejects(access(join(data, "knowledge", "mac-sources", "mail.json")), "the Mail index is deleted");
  const afterRevoke = await service.searchForAgent({ workspace, query: "porto budget offsite", limit: 8 });
  assert.equal(afterRevoke.results.some((result) => result.source?.kind === "mail"), false);
  assert.deepEqual(afterRevoke.macSources, ["notes", "calendar"]);
  assert.equal((await service.listMacSources({ workspace })).sources.find((source) => source.kind === "mail")?.state, "not-enrolled");
  await assert.rejects(service.refreshMacSource({ workspace, kind: "mail" }), /Mail is not enrolled/u);

  connectors = ["notes", "mail"];
  const afterOff = await service.search({ workspace, query: "porto laptops offsite", limit: 8 });
  assert.equal(afterOff.results.some((result) => result.source?.kind === "calendar"), false, "the Calendar connector is off");
  await assert.rejects(access(join(data, "knowledge", "mac-sources", "calendar.json")), "turning the connector off deletes the index");
  const calendar = (await service.listMacSources({ workspace })).sources.find((source) => source.kind === "calendar")!;
  assert.deepEqual([calendar.enrolled, calendar.state, calendar.items], [true, "connector-off", 0]);
  connectors = ["notes", "mail", "calendar"];
  assert.equal((await service.listMacSources({ workspace })).sources.find((source) => source.kind === "calendar")?.state, "needs-refresh", "nothing comes back until Refresh");
  assert.equal((await service.search({ workspace, query: "laptops", limit: 8 })).results.length, 0);
  await service.refreshMacSource({ workspace, kind: "calendar" });
  await service.whenIdle();
  assert.equal((await service.search({ workspace, query: "laptops", limit: 8 })).results[0]?.source?.kind, "calendar");
});

test("row 1483: a refresh revoked before it publishes writes nothing; a search racing a connector change drops that source", async (t) => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let started: () => void = () => {};
  const readStarted = new Promise<void>((resolve) => (started = resolve));
  const { service, data, workspace } = await setup(t, {
    createClient: (helperPath, kind): AppleDataMcpClient => {
      const real = createAppleDataMcpClient({ helperPath, connectors: [kind], label: kind, clientName: "test" });
      return {
        async callTool(name, args) {
          if (name === "notes_read") {
            started();
            await gate;
          }
          return real.callTool(name, args);
        },
        close: () => real.close(),
      };
    },
  });
  await service.enrollMacSource({ workspace, kind: "notes" });
  await readStarted;
  assert.equal((await service.listMacSources({ workspace })).sources[0]?.state, "refreshing");
  await service.revokeMacSource({ workspace, kind: "notes" });
  release();
  await service.whenIdle();
  await assert.rejects(access(join(data, "knowledge", "mac-sources", "notes.json")), "the revoked refresh published nothing");
  assert.equal((await service.search({ workspace, query: "groceries", limit: 4 })).results.length, 0);

  // A search that started while Calendar was on, finishing after it was turned off, returns none of it.
  const directory = await tempDir(t, "race");
  const helper = await fakeHelper(t);
  let calls = 0;
  const mac = createKnowledgeMacSources({
    directory,
    access: { resolve: async () => ({ connectors: calls++ < 3 ? ["calendar"] : [], helperPath: helper.path }) },
    now: Date.now,
    changed: () => {},
  });
  await mac.enroll("calendar");
  await mac.whenIdle();
  const snapshot = await mac.searchSnapshot();
  assert.deepEqual(snapshot.kinds, ["calendar"]);
  assert.deepEqual([...(await snapshot.stillSearchable())], [], "the connector went off during the search");
  mac.dispose();
});

test("row 1483: a permission withdrawn in macOS deletes the index; remote projects and other apps never search Mac sources", async (t) => {
  const { service, data, helper, workspace } = await setup(t);
  await enrollAll(service, workspace, ["mail"]);
  await access(join(data, "knowledge", "mac-sources", "mail.json"));
  await helper.setFixture({ ...FIXTURE, deny: ["mail"] });
  await service.refreshMacSource({ workspace, kind: "mail" });
  await service.whenIdle();
  const mail = (await service.listMacSources({ workspace })).sources.find((source) => source.kind === "mail")!;
  assert.equal(mail.state, "failed");
  assert.match(mail.error ?? "", /Mail access has not been granted to Orvlet\. Open Settings → Connectors/u);
  await assert.rejects(access(join(data, "knowledge", "mac-sources", "mail.json")), "the helper's refusal removes what was indexed");

  await helper.setFixture(FIXTURE);
  await service.refreshMacSource({ workspace, kind: "mail" });
  await service.whenIdle();
  assert.ok((await service.search({ workspace, query: "porto", limit: 4 })).results.length > 0);
  const remote = { workspacePath: workspace.workspacePath, remoteSessionId: "ssh-1" };
  await assert.rejects(service.searchForAgent({ workspace: remote, query: "porto", limit: 4 }), /remote projects are not supported/u);
  assert.equal((await service.search({ workspace: remote, query: "porto", limit: 4 })).results.length, 0, "a remote project's settings search has no Mac sources");
  assert.equal((await service.listMacSources({ workspace: remote })).available, false);
  await assert.rejects(service.enrollMacSource({ workspace: remote, kind: "notes" }), /only from projects on this Mac/u);
  assert.equal((await service.searchForMcpBridge({ workspaces: [workspace], query: "porto" })).results.length, 0, "other apps never see Mac sources");
});

test("row 1483: conflicts flag differing facts about one subject, never agreement", () => {
  assert.deepEqual(passageFacts("Moved to Porto on 2026-11-12 at 9:30 am, room B-2, budget $5,500, Tuesday."), ["2026-11-12", "9:30 am", "$5,500", "Tuesday", "room B-2"]);
  const base = { collectionId: "kc_mac-notes", collectionName: "Notes on this Mac", startLine: 1, endLine: 2, score: 1 };
  const agreeing = detectKnowledgeConflicts([
    { ...base, path: "mac/notes/a", text: "Offsite on 2026-11-05", source: { kind: "notes", title: "Offsite", date: "2026-10-01T00:00:00Z", dateKind: "modified" } },
    { ...base, path: "mac/mail/b", text: "Offsite on 2026-11-05", source: { kind: "mail", title: "Re: Offsite", date: "2026-10-05T00:00:00Z", dateKind: "received" } },
  ]);
  assert.deepEqual(agreeing, [], "the same facts at different dates are agreement");
  const differing = detectKnowledgeConflicts([
    { ...base, path: "mac/notes/a", text: "Offsite on 2026-11-05", source: { kind: "notes", title: "Offsite", date: "2026-10-01T00:00:00Z", dateKind: "modified" } },
    { ...base, path: "mac/notes/c", text: "Groceries: 2 eggs", source: { kind: "notes", title: "Groceries", date: "2026-10-09T00:00:00Z", dateKind: "modified" } },
    { ...base, path: "mac/mail/b", text: "Offsite on 2026-11-12", source: { kind: "mail", title: "Fwd: Re: Offsite", date: "2026-10-05T00:00:00Z", dateKind: "received" } },
  ]);
  assert.deepEqual(differing.map((conflict) => [conflict.subject, conflict.results, conflict.newest]), [["Offsite", [1, 3], 3]]);
});

test("row 1483: Mail automation triggers still read the inbox through the shared helper client", async (t) => {
  const helper = await fakeHelper(t);
  const source = createAutomationAppleMailSource(helper.path);
  assert.ok(source);
  try {
    const messages = await source.listInbox(5);
    assert.deepEqual(messages.map((message) => message.subject), ["Re: Team offsite"]);
    assert.match((await source.readMessage("77")).body ?? "", /Porto/u);
  } finally {
    source.close();
  }
});
