import { PermissionService } from "../apps/orvlet-cli/packages/core/src/permission/service.ts";
import { ToolExecutorImpl } from "../apps/orvlet-cli/packages/core/src/tool/executor/impl.ts";
import { createToolRegistry } from "../apps/orvlet-cli/packages/core/src/tool/registry.ts";
import type { PermissionBrokerRequest, SessionId } from "@orvlet/contracts";
// Run with: pnpm exec tsx --test tests/carddav-contacts.row3240.test.ts
// Row 3240 and specs/carddav-contacts.md: the Local Host's CardDAV contact account (separate from
// mail account address books), contact search/update through AccountRead / AccountWrite, explicit
// VCF/CSV preview-then-apply import, export, ETag conflicts, idempotent re-import, formula-as-text
// and offline refusal. The CardDAV server is a loopback scripted service with fictional data only;
// no real address book or vendor service was contacted.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AccountConnectorPortAccount } from "@orvlet/contracts";
import {
  accountConnectorsCommandSchema,
  orvletAccountConnectorRequestParamsSchema,
  type AccountConnectorsCommand,
  type AccountConnectorsCommandResult,
  type ContactSummary,
} from "../packages/shared/src/account-connectors/index.ts";
import { createAccountConnectorToolEntries } from "../apps/orvlet-cli/packages/core/src/tool/handlers/account-connectors.ts";
import { accountReadRuleContent } from "../apps/orvlet-cli/packages/core/src/tool/handlers/account-connectors.ts";
import { createAccountConnectorsHost, type AccountConnectorsHostHandle } from "../packages/desktop/src/host/accountConnectorsHost.ts";
import { startTestCardDavServer, type TestCardDavServer } from "./support/testCardDavServer.ts";

const PROJECT = "/Users/fixture/carddav-project";
const USER = "contact-fixture";
const PASSWORD = "carddav-password-3240-fixture";
const FIXTURES = join(process.cwd(), "tests", "fixtures", "carddav");

interface Fixture {
  host: AccountConnectorsHostHandle;
  server: TestCardDavServer;
  accountId: string;
  offline: { value: boolean };
  requestsBefore: () => number;
}

async function setup(t: test.TestContext): Promise<Fixture> {
  const dataRoot = await mkdtemp(join(tmpdir(), "orvlet-carddav-"));
  const server = await startTestCardDavServer({ username: USER, password: PASSWORD });
  const credentials = new Map<string, string>();
  const offline = { value: false };
  const host = createAccountConnectorsHost({
    dataRoot,
    credentials: {
      load: async (key) => credentials.get(key) ?? null,
      save: async (key, value) => void credentials.set(key, value),
      delete: async (key) => void credentials.delete(key),
    },
    isOffline: async () => offline.value,
    logger: { info: () => undefined, warn: () => undefined },
  });
  t.after(async () => {
    host.dispose();
    await server.close();
    await rm(dataRoot, { recursive: true, force: true });
  });
  const saved = await host.service.run({
    type: "save",
    draft: { kind: "carddav", label: "Fixture contacts", settings: { url: server.baseUrl, username: USER } },
    secret: { password: PASSWORD },
  });
  assert.equal(saved.ok, true, saved.ok ? "" : saved.message);
  const accountId = saved.ok ? saved.accountId : undefined;
  assert.ok(accountId);
  const used = await host.service.run({ type: "setProject", accountId, project: PROJECT, enabled: true });
  assert.equal(used.ok, true, JSON.stringify(used));
  return { host, server, accountId, offline, requestsBefore: () => server.requests.length };
}

function seed(server: TestCardDavServer, name: string, raw: string, etag: string): string {
  const href = new URL(name, server.addressBookUrl).toString();
  server.cards.set(decodeURIComponent(new URL(href).pathname), { raw, etag });
  return href;
}

function rawCard(options: { uid: string; name: string; email: string; extra?: string }): string {
  return [
    "BEGIN:VCARD",
    "VERSION:4.0",
    `UID:${options.uid}`,
    `FN:${options.name}`,
    `N:${options.name.split(" ").at(-1)};${options.name.split(" ").slice(0, -1).join(" ")};;;`,
    `EMAIL;TYPE=work:${options.email}`,
    "TEL;TYPE=cell:+1 555 0100",
    ...(options.extra ? [options.extra] : []),
    "END:VCARD",
    "",
  ].join("\r\n");
}

async function agentTools(fixture: Fixture) {
  const summaries = await fixture.host.summariesFor(PROJECT);
  const port = {
    accounts: () => summaries,
    read: async (input: { sessionId: string; account: string; request: Record<string, unknown> }) => {
      const params = orvletAccountConnectorRequestParamsSchema.parse({
        requestId: "fixture-request",
        sessionId: input.sessionId,
        workspace: { workspacePath: PROJECT, workspaceKey: PROJECT },
        account: input.account,
        call: { tool: "read", request: input.request },
      });
      return fixture.host.handleAgentRequest(params, { workspaceKey: PROJECT, remote: false });
    },
    write: async (input: { sessionId: string; account: string; request: Record<string, unknown> }) => {
      const params = orvletAccountConnectorRequestParamsSchema.parse({
        requestId: "fixture-request",
        sessionId: input.sessionId,
        workspace: { workspacePath: PROJECT, workspaceKey: PROJECT },
        account: input.account,
        call: { tool: "write", request: input.request },
      });
      return fixture.host.handleAgentRequest(params, { workspaceKey: PROJECT, remote: false });
    },
  };
  const accounts: AccountConnectorPortAccount[] = summaries;
  const [read, write] = createAccountConnectorToolEntries({ ...port, accounts: () => accounts });
  const call = async (entry: typeof read, input: Record<string, unknown>) => {
    const context = { sessionId: "session-3240" } as never;
    const validated = await entry!.validateInput?.(input, context);
    if (validated && !validated.result) return { failure: validated.message };
    const resolved = await entry!.resolveInput?.(input, context);
    if (resolved && !resolved.result) return { failure: resolved.message };
    const finalInput = (resolved?.result ? resolved.input : input) as Record<string, unknown>;
    const output = (await entry!.handler(finalInput, context)) as { ok?: boolean; code?: string; text?: string };
    return { input: finalInput, output, text: entry!.formatModelContent ? String(entry!.formatModelContent(output)) : "" };
  };
  return { summaries, read: read!, write: write!, call };
}

async function command(fixture: Fixture, value: AccountConnectorsCommand): Promise<AccountConnectorsCommandResult> {
  return fixture.host.service.run(value);
}

async function search(fixture: Fixture, query?: string): Promise<ContactSummary[]> {
  const { read, call } = await agentTools(fixture);
  const answer = await call(read, { account: fixture.accountId, operation: "contact_search", ...(query ? { query } : {}) });
  assert.equal(answer.output?.ok, true, JSON.stringify(answer));
  const response = await fixture.host.handleAgentRequest(
    orvletAccountConnectorRequestParamsSchema.parse({
      requestId: "fixture-search",
      sessionId: "session-3240",
      workspace: { workspacePath: PROJECT, workspaceKey: PROJECT },
      account: fixture.accountId,
      call: { tool: "read", request: { operation: "contact_search", ...(query ? { query } : {}) } },
    }),
    { workspaceKey: PROJECT, remote: false },
  );
  assert.equal(response.ok, true, JSON.stringify(response));
  return (response as { result: { contacts: ContactSummary[] } }).result.contacts;
}

test("the account is local until Check, and the agent sees contacts as a kind separate from mail", async (t) => {
  const fixture = await setup(t);
  const before = fixture.requestsBefore();
  const state = await fixture.host.service.getState();
  assert.equal(fixture.requestsBefore(), before, "reading account state must not contact CardDAV");
  const view = state.accounts.find((candidate) => candidate.account.id === fixture.accountId);
  assert.equal(view?.account.kind, "carddav");
  assert.equal(view?.hasSecret, true);
  const summaries = await fixture.host.summariesFor(PROJECT);
  assert.deepEqual(summaries.map((summary) => summary.kind), ["carddav"]);
  assert.deepEqual(summaries[0]!.reads, ["contact_search"]);
  assert.deepEqual(summaries[0]!.writes, ["contact_update"]);
  assert.deepEqual(summaries[0]!.resources, ["contacts"]);
  const seeded = seed(fixture.server, "zoe.vcf", rawCard({ uid: "urn:uuid:zoe-3240", name: "Zoë Ångström", email: "zoe@example.test" }), '"seed-zoe"');
  assert.ok(seeded);

  const checked = await command(fixture, { type: "check", accountId: fixture.accountId });
  assert.equal(checked.ok, true, checked.ok ? "" : checked.message);
  assert.match(checked.ok ? (checked.message ?? "") : "", /Fixture Contacts" at 127\.0\.0\.1/u);
  const after = (await fixture.host.service.getState()).accounts.find((candidate) => candidate.account.id === fixture.accountId);
  assert.match(after?.account.identity ?? "", /Fixture Contacts at 127\.0\.0\.1/u);

  // A mail account's summary never advertises contact operations.
  const mail = await fixture.host.service.run({
    type: "save",
    draft: {
      kind: "mail",
      label: "Mail, not contacts",
      settings: {
        address: "me@example.test",
        username: "me@example.test",
        imap: { host: "127.0.0.1", port: 1, security: "none" },
        smtp: null,
        mailboxes: ["INBOX"],
      },
    },
    secret: { password: "mail-fixture-password" },
  });
  assert.equal(mail.ok, true, mail.ok ? "" : mail.message);
  if (mail.ok && mail.accountId) {
    await fixture.host.service.run({ type: "setProject", accountId: mail.accountId, project: PROJECT, enabled: true });
    const mixed = await fixture.host.summariesFor(PROJECT);
    const mailSummary = mixed.find((summary) => summary.kind === "mail")!;
    assert.deepEqual(mailSummary.reads, ["mail_search", "mail_read"]);
    assert.equal(mailSummary.reads.includes("contact_search" as never), false);
  }
});

test("contact search and ETag-guarded update through AccountRead and AccountWrite", async (t) => {
  const fixture = await setup(t);
  const href = seed(
    fixture.server,
    "zoe.vcf",
    rawCard({ uid: "urn:uuid:zoe-3240", name: "Zoë Ångström", email: "zoe@example.test", extra: "X-CUSTOM:keep-me" }),
    '"seed-zoe"',
  );
  seed(fixture.server, "li.vcf", rawCard({ uid: "urn:uuid:li-3240", name: "李 明", email: "liming@example.test" }), '"seed-li"');
  const { read, write, call } = await agentTools(fixture);

  const found = await call(read, { account: fixture.accountId, operation: "contact_search" });
  assert.equal(found.output?.ok, true, JSON.stringify(found));
  assert.equal(accountReadRuleContent(found.input), `${fixture.accountId}:contacts`);
  assert.match(found.text, /Zoë Ångström/u);
  assert.match(found.text, /李 明/u);
  assert.match(found.text, /Etag: "seed-zoe"/u);
  const all = await search(fixture);
  const zoeContact = all.find((contact) => contact.uid === "urn:uuid:zoe-3240")!;
  assert.equal(zoeContact.name, "Zoë Ångström");
  assert.deepEqual(zoeContact.emails, [{ value: "zoe@example.test", type: "work" }]);

  const updated = await call(write, {
    account: fixture.accountId,
    operation: "contact_update",
    id: zoeContact.id,
    expectedEtag: zoeContact.etag,
    name: "Zoë A. Ångström",
    organization: "Northwind Traders",
    title: "Chief Contact",
    note: "Updated by a fixture; =1+1 is text.",
    emails: ["zoe@example.test", "zoe.second@example.test"],
    phones: ["+1 555 0100"],
  });
  assert.equal(updated.output?.ok, true, JSON.stringify(updated));
  const resolved = updated.input?.resolved as { resource?: string } | undefined;
  assert.equal(resolved?.resource, `contact/${href}`);
  assert.match(updated.text, /Updated the contact/u);
  const stored = fixture.server.cards.get(decodeURIComponent(new URL(href).pathname))!;
  assert.match(stored.raw, /FN:Zoë A\. Ångström/u);
  assert.match(stored.raw, /X-CUSTOM:keep-me/u, "an unmanaged property is preserved");
  assert.match(stored.raw, /NOTE:Updated by a fixture\\; =1\+1 is text\./u);

  const before = stored.raw;
  const putCount = fixture.server.requests.filter((request) => request.method === "PUT").length;
  const conflict = await call(write, {
    account: fixture.accountId,
    operation: "contact_update",
    id: zoeContact.id,
    expectedEtag: zoeContact.etag,
    name: "Should not win",
    emails: ["zoe@example.test"],
  });
  assert.equal(conflict.output?.ok, false);
  assert.equal(conflict.output?.code, "conflict");
  assert.equal(fixture.server.requests.filter((request) => request.method === "PUT").length, putCount, "a conflict is not retried");
  assert.equal(fixture.server.cards.get(decodeURIComponent(new URL(href).pathname))!.raw, before, "the remote contact is untouched");

  const outside = await call(write, {
    account: fixture.accountId,
    operation: "contact_update",
    id: new URL("../outside.vcf", fixture.server.addressBookUrl).toString(),
    expectedEtag: '"x"',
    name: "Outside",
    emails: ["outside@example.test"],
  });
  assert.equal(outside.output?.ok, false);
  assert.equal(outside.output?.code, "resource");
});

test("VCF import previews, writes only after confirm, and re-imports idempotently", async (t) => {
  const fixture = await setup(t);
  const zoeHref = seed(
    fixture.server,
    "zoe.vcf",
    rawCard({ uid: "urn:uuid:11111111-2222-3333-4444-555555555555", name: "Old Ze", email: "old@example.test", extra: "X-CUSTOM:keep-vcf" }),
    '"old-zoe"',
  );
  const content = await readFile(join(FIXTURES, "unicode-quoting.vcf"), "utf8");
  const puts = () => fixture.server.requests.filter((request) => request.method === "PUT").length;
  const before = puts();
  const preview = await command(fixture, {
    type: "previewContactImport",
    accountId: fixture.accountId,
    format: "vcf",
    content,
    fileName: "unicode-quoting.vcf",
  });
  assert.equal(preview.ok, true, preview.ok ? "" : preview.message);
  const plan = preview.ok ? preview.contactImport : undefined;
  assert.ok(plan);
  assert.equal(plan.total, 2);
  assert.equal(plan.create, 1);
  assert.equal(plan.update, 1);
  assert.equal(plan.unchanged, 0);
  assert.equal(plan.addressBook, "Fixture Contacts");
  assert.deepEqual(plan.samples.map((sample) => sample.action).sort(), ["create", "update"]);
  assert.equal(puts(), before, "preview writes nothing");

  const applied = await command(fixture, { type: "applyContactImport", accountId: fixture.accountId, importId: plan.importId, confirm: true });
  assert.equal(applied.ok, true, applied.ok ? "" : applied.message);
  const result = applied.ok ? applied.contactImportResult : undefined;
  assert.deepEqual(result && { created: result.created, updated: result.updated, unchanged: result.unchanged }, { created: 1, updated: 1, unchanged: 0 });
  const storedZoe = fixture.server.cards.get(decodeURIComponent(new URL(zoeHref).pathname))!;
  assert.match(storedZoe.raw, /FN:Zoë Ångström\\, Jr\./u);
  assert.match(storedZoe.raw, /X-CUSTOM:keep-vcf/u, "unknown vCard properties survive an import update");
  assert.match(storedZoe.raw, /NOTE:Line one\\nLine two\\, with a comma\\; and a semicolon\./u);

  const again = await command(fixture, {
    type: "previewContactImport",
    accountId: fixture.accountId,
    format: "vcf",
    content,
    fileName: "unicode-quoting.vcf",
  });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.deepEqual(again.ok ? { create: again.contactImport?.create, update: again.contactImport?.update, unchanged: again.contactImport?.unchanged } : undefined, { create: 0, update: 0, unchanged: 2 });
  const putCount = puts();
  const noop = await command(fixture, { type: "applyContactImport", accountId: fixture.accountId, importId: again.ok ? again.contactImport!.importId : "", confirm: true });
  assert.equal(noop.ok, true, JSON.stringify(noop));
  assert.equal(puts(), putCount, "an idempotent re-import sends no PUT");

  // The same preview can never be applied twice.
  const replay = await command(fixture, { type: "applyContactImport", accountId: fixture.accountId, importId: plan.importId, confirm: true });
  assert.equal(replay.ok, false);
  assert.match(replay.ok ? "" : replay.message, /expired or was already used/u);

  const invalid = await readFile(join(FIXTURES, "invalid-no-contact-point.vcf"), "utf8");
  const refused = await command(fixture, {
    type: "previewContactImport",
    accountId: fixture.accountId,
    format: "vcf",
    content: invalid.replace(/^FN:[^\r\n]*/mu, "FN:").replace(/^N:[^\r\n]*/mu, "N:"),
  });
  assert.equal(refused.ok, false);
  assert.match(refused.ok ? "" : refused.message, /no name/u);
  assert.equal(fixture.host.service.getState() instanceof Promise, true);
});

test("CSV import handles quoting, Unicode and multiple values, never executes formulas, and exports guarded CSV", async (t) => {
  const fixture = await setup(t);
  const content = await readFile(join(FIXTURES, "mixed-contacts.csv"), "utf8");
  const preview = await command(fixture, {
    type: "previewContactImport",
    accountId: fixture.accountId,
    format: "csv",
    content,
    fileName: "mixed-contacts.csv",
  });
  assert.equal(preview.ok, true, preview.ok ? "" : preview.message);
  const plan = preview.ok ? preview.contactImport : undefined;
  assert.ok(plan);
  assert.equal(plan.create, 3);
  assert.equal(plan.update, 0);
  assert.equal(plan.total, 3);
  assert.ok(plan.samples.some((sample) => sample.name === "Okafor, Chidi" && sample.emails.length === 2));
  assert.equal(plan.warnings.length, 0);

  const applied = await command(fixture, { type: "applyContactImport", accountId: fixture.accountId, importId: plan.importId, confirm: true });
  assert.equal(applied.ok, true, applied.ok ? "" : applied.message);
  const contacts = await search(fixture);
  const okafor = contacts.find((contact) => contact.name === "Okafor, Chidi")!;
  assert.deepEqual(okafor.emails.map((email) => email.value), ["chidi@example.test", "chidi.okafor@example.test"]);
  assert.equal(okafor.phones.length, 2);
  assert.equal(okafor.organization, "Lagos Design Guild");
  const formula = contacts.find((contact) => contact.name.startsWith("=HYPERLINK"))!;
  assert.equal(formula.name, '=HYPERLINK("https://example.test")', "a formula-like name is a literal string");

  const exported = await command(fixture, { type: "exportContacts", accountId: fixture.accountId, format: "csv" });
  assert.equal(exported.ok, true, exported.ok ? "" : exported.message);
  const csv = exported.ok ? exported.contactExport!.content : "";
  assert.match(csv, /^Name,Organization,Title,Email,Phone,Note,UID\r\n/u);
  assert.match(csv, /"Okafor, Chidi"/u);
  assert.match(csv, /""and""/u);
  assert.match(csv, /"First line\nSecond line — Unicode: 李 明"/u);
  assert.match(csv, /"'=HYPERLINK\(""https:\/\/example\.test""\)"/u, "a spreadsheet formula is neutralized on export");
  assert.match(csv, /'=1\+1 stays text/u);
  assert.equal(exported.ok ? exported.contactExport!.contacts : 0, 3);

  const vcf = await command(fixture, { type: "exportContacts", accountId: fixture.accountId, format: "vcf" });
  assert.equal(vcf.ok, true, JSON.stringify(vcf));
  assert.match(vcf.ok ? vcf.contactExport!.content : "", /BEGIN:VCARD\r\nVERSION:4\.0/u);
  assert.match(vcf.ok ? vcf.contactExport!.fileName : "", /^contacts-\d{4}-\d{2}-\d{2}\.vcf$/u);
});

test("a changed remote contact is a conflict during import, and offline refuses every request", async (t) => {
  const fixture = await setup(t);
  const href = seed(
    fixture.server,
    "zoe.vcf",
    rawCard({ uid: "urn:uuid:11111111-2222-3333-4444-555555555555", name: "Old Ze", email: "old@example.test" }),
    '"old-zoe"',
  );
  const csv = [
    "Name,Organization,Title,Email,Phone,Note,UID",
    "New Ze,Example,Engineer,new@example.test,+1 555 0100,changed,urn:uuid:11111111-2222-3333-4444-555555555555",
    "",
  ].join("\r\n");
  const preview = await command(fixture, { type: "previewContactImport", accountId: fixture.accountId, format: "csv", content: csv });
  assert.equal(preview.ok, true, JSON.stringify(preview));
  const plan = preview.ok ? preview.contactImport : undefined;
  assert.ok(plan);
  const external = rawCard({ uid: "urn:uuid:11111111-2222-3333-4444-555555555555", name: "Changed Elsewhere", email: "elsewhere@example.test" });
  fixture.server.edit(href, external);
  const applied = await command(fixture, { type: "applyContactImport", accountId: fixture.accountId, importId: plan.importId, confirm: true });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const result = applied.ok ? applied.contactImportResult : undefined;
  assert.equal(result?.conflicts, 1);
  assert.equal(result?.updated, 0);
  assert.match(result?.messages.join(" ") ?? "", /not overwritten/u);
  assert.equal(fixture.server.cards.get(decodeURIComponent(new URL(href).pathname))!.raw, external, "the external edit is preserved");

  fixture.offline.value = true;
  const before = fixture.server.requests.length;
  const { read, call } = await agentTools(fixture);
  const refused = await call(read, { account: fixture.accountId, operation: "contact_search" });
  assert.equal(refused.output?.ok, false);
  assert.equal(refused.output?.code, "offline");
  const previewOffline = await command(fixture, { type: "previewContactImport", accountId: fixture.accountId, format: "csv", content: csv });
  assert.equal(previewOffline.ok, false);
  assert.match(previewOffline.ok ? "" : previewOffline.message, /Work offline/u);
  assert.equal(fixture.server.requests.length, before, "offline sends no request");
});

test("a rejected password fails closed without appearing in a result, and confirm:false is invalid", async (t) => {
  const fixture = await setup(t);
  const bad = await fixture.host.service.run({
    type: "save",
    draft: { kind: "carddav", label: "Wrong password", settings: { url: fixture.server.baseUrl, username: USER } },
    secret: { password: "wrong-password-fixture-3240" },
  });
  assert.equal(bad.ok, true, bad.ok ? "" : bad.message);
  const badId = bad.ok ? bad.accountId : undefined;
  assert.ok(badId);
  const checked = await command(fixture, { type: "check", accountId: badId });
  assert.equal(checked.ok, false);
  assert.equal((checked.ok ? "" : checked.message).includes("wrong-password-fixture-3240"), false);
  assert.match(checked.ok ? "" : checked.message, /HTTP 401|rejected/u);

  const parsed = accountConnectorsCommandSchema.safeParse({ type: "applyContactImport", accountId: badId, importId: "imp-0123456789ab", confirm: false });
  assert.equal(parsed.success, false);
});

test("concurrent confirmation consumes one import preview exactly once", async (t) => {
  const fixture = await setup(t);
  const preview = await command(fixture, { type: "previewContactImport", accountId: fixture.accountId,
    format: "csv", content: 'name,email\r\nConcurrent,one@example.test\r\n' });
  assert.ok(preview.ok && preview.contactImport, JSON.stringify(preview));
  const apply = { type: "applyContactImport" as const, accountId: fixture.accountId,
    importId: preview.contactImport.importId, confirm: true as const };
  const results = await Promise.all([command(fixture, apply), command(fixture, apply)]);
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal(fixture.server.requests.filter((request) => request.method === "PUT").length, 1);
});

test("account edits invalidate import previews and remote additions/deletions appear on the next search", async (t) => {
  const fixture = await setup(t);
  const href = seed(fixture.server, "first.vcf", rawCard({ uid: "first", name: "First", email: "first@example.test" }), '"first"');
  assert.equal((await search(fixture)).length, 1);
  fixture.server.cards.delete(new URL(href).pathname);
  seed(fixture.server, "second.vcf", rawCard({ uid: "second", name: "Second", email: "second@example.test" }), '"second"');
  assert.deepEqual((await search(fixture)).map((contact) => contact.name), ["Second"]);
  const preview = await command(fixture, { type: "previewContactImport", accountId: fixture.accountId,
    format: "csv", content: 'name,email\r\nImport,new@example.test\r\n' });
  assert.ok(preview.ok && preview.contactImport);
  const saved = await command(fixture, { type: "save", accountId: fixture.accountId,
    draft: { kind: "carddav", label: "Changed", settings: { url: fixture.server.baseUrl, username: USER } } });
  assert.ok(saved.ok);
  const applied = await command(fixture, { type: "applyContactImport", accountId: fixture.accountId,
    importId: preview.contactImport.importId, confirm: true });
  assert.equal(applied.ok, false);
  assert.equal(fixture.server.requests.filter((request) => request.method === "PUT").length, 0);
});


test("CardDAV AccountWrite denial sends no write, and approval authorizes one conditional PUT", async (t) => {
  const fixture = await setup(t);
  const href = seed(fixture.server, "approved.vcf", rawCard({ uid: "approval", name: "Before", email: "before@example.test" }), '"approval"');
  const { write } = await agentTools(fixture);
  const registry = createToolRegistry(); registry.register(write);
  let allow = false;
  const asked: PermissionBrokerRequest[] = [];
  const executor = new ToolExecutorImpl({ registry, permissionService: new PermissionService(),
    permissionBroker: { requestPermission: async (request) => { asked.push(request);
      return allow ? { decision: "allow", reason: "Approved once" } : { decision: "deny", reason: "Denied" }; } },
    emitEvent: async () => undefined, sessionId: "session-3240" as SessionId,
    sessionStore: { getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => null, saveProjectPermission: async () => null } as never,
    workingDirectory: PROJECT, workspaceRoot: PROJECT, mode: "yolo" });
  const input = { account: fixture.accountId, operation: "contact_update", id: href,
    expectedEtag: '"approval"', name: "After", emails: ["after@example.test"] };
  const denied = await executor.execute({ id: "deny-contact", name: "AccountWrite", input });
  assert.equal(denied.success, false);
  assert.equal(fixture.server.requests.filter((request) => request.method === "PUT").length, 0);
  allow = true;
  const approved = await executor.execute({ id: "approve-contact", name: "AccountWrite", input });
  assert.equal(approved.success, true, JSON.stringify(approved));
  assert.equal(asked.length, 2);
  const puts = fixture.server.requests.filter((request) => request.method === "PUT");
  assert.equal(puts.length, 1); assert.equal(puts[0]!.headers["if-match"], '"approval"');
});

test("partial CardDAV reports refuse import planning; one conflict does not retry or stop independent contacts", async (t) => {
  const fixture = await setup(t);
  const href = seed(fixture.server, "partial.vcf", rawCard({ uid: "partial", name: "Remote", email: "remote@example.test" }), '"partial"');
  fixture.server.setReportFailure(new URL(href).pathname);
  const content = 'name,email\r\nFirst,first@example.test\r\nSecond,second@example.test\r\n';
  const partial = await command(fixture, { type: "previewContactImport", accountId: fixture.accountId, format: "csv", content });
  assert.equal(partial.ok, false);
  assert.equal(fixture.server.requests.filter((request) => request.method === 'PUT').length, 0);
  fixture.server.setReportFailure(null);
  const preview = await command(fixture, { type: "previewContactImport", accountId: fixture.accountId, format: "csv", content });
  assert.ok(preview.ok && preview.contactImport);
  fixture.server.failNextPut(412);
  const applied = await command(fixture, { type: "applyContactImport", accountId: fixture.accountId, importId: preview.contactImport.importId, confirm: true });
  assert.ok(applied.ok && applied.contactImportResult);
  assert.equal(applied.contactImportResult.conflicts, 1);
  assert.equal(applied.contactImportResult.created, 1);
  assert.equal(fixture.server.requests.filter((request) => request.method === 'PUT').length, 2);
});

test("CSV name-only contacts round trip, and over-limit values fail without writes", async (t) => {
  const fixture = await setup(t);
  const valid = await command(fixture, { type: "previewContactImport", accountId: fixture.accountId,
    format: "csv", content: 'name,email\r\nName Only,\r\n' });
  assert.ok(valid.ok && valid.contactImport);
  const applied = await command(fixture, { type: "applyContactImport", accountId: fixture.accountId,
    importId: valid.contactImport.importId, confirm: true });
  assert.ok(applied.ok);
  assert.deepEqual((await search(fixture)).map((contact) => contact.name), ["Name Only"]);
  const before = fixture.server.requests.filter((request) => request.method === 'PUT').length;
  const invalid = await command(fixture, { type: "previewContactImport", accountId: fixture.accountId,
    format: "csv", content: `name,email\r\nToo Long,${'x'.repeat(321)}\r\n` });
  assert.equal(invalid.ok, false);
  assert.equal(fixture.server.requests.filter((request) => request.method === 'PUT').length, before);
});


for (const format of ["vcf", "csv"] as const) {
  test(`incomplete ${format} export fails before returning save content`, async (t) => {
    const fixture = await setup(t);
    seed(fixture.server, "valid.vcf", rawCard({ uid: "valid", name: "Readable", email: "readable@example.test" }), '"1"');
    seed(fixture.server, "bad.vcf", "BEGIN:VCARD\r\nVERSION:4.0\r\nEND:VCARD\r\n", '"2"');
    const result = await command(fixture, { type: "exportContacts", accountId: fixture.accountId, format });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.match(!result.ok ? result.message : "", /incomplete|skipped/iu);
    assert.equal("contactExport" in result, false);
  });
}
