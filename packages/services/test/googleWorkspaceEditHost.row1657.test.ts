// Run with: pnpm exec tsx --test packages/services/test/googleWorkspaceEditHost.row1657.test.ts
// Row 1657 (specs/google-workspace-in-place-edit.md): the Local Host's side of the in-place edit
// tools and the Google Picker step, against Orvlet's loopback Google Workspace double (OAuth sign-in,
// Drive, Docs, Sheets, Slides and a Picker stub). It proves Orvlet's side only, never Google's.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { GOOGLE_WORKSPACE_PICKER_KEY, GOOGLE_WORKSPACE_TEST_BASE_URL_ENV, formatGoogleSelectionReference, tryParseGoogleFileReference } from "@orvlet/shared";
import type { ICredentialService } from "../src/credential/credential.js";
import { GOOGLE_EDIT_PROPOSALS_PER_TASK } from "../src/google-workspace/googleWorkspaceEditHost.js";
import { createGoogleWorkspaceService } from "../src/google-workspace/googleWorkspaceService.js";
import { parsePickedDocuments, startGooglePickerPage } from "../src/google-workspace/googleWorkspacePicker.js";
import { FakeGoogleWorkspace } from "../../../tests/support/fakeGoogleWorkspace.js";

const workspace = { workspacePath: "/tmp/project", workspaceKey: "/tmp/project" };
const DOC = "doc1657aaaaaaaaaaaaaa";
const SHEET = "sheet1657bbbbbbbbbbbb";
const DECK = "deck1657cccccccccccccc";
const docLink = `https://docs.google.com/document/d/${DOC}/edit`;

let fake: FakeGoogleWorkspace;
let dir: string;
let stored: Map<string, string>;

const credentials = (): ICredentialService => ({
  load: async (key) => stored.get(key) ?? null,
  save: async (key, value) => void stored.set(key, value),
  delete: async (key) => void stored.delete(key),
});
const makeService = (over: { offline?: () => boolean } = {}) =>
  createGoogleWorkspaceService({
    credentials: credentials(),
    directory: join(dir, "google-workspace"),
    fetch,
    env: { [GOOGLE_WORKSPACE_TEST_BASE_URL_ENV]: fake.base },
    isOffline: async () => over.offline?.() === true,
  });
type Service = ReturnType<typeof makeService>;

async function until<T>(read: () => Promise<T | undefined | false>, label: string): Promise<T> {
  for (let i = 0; i < 200; i += 1) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out: ${label}`);
}

async function signIn(service: Service) {
  await service.saveClient({ clientId: fake.clientId, clientSecret: fake.clientSecret });
  const consent = await service.describeSignIn();
  await service.beginSignIn({ confirmClientId: consent.clientId });
  await until(async () => !(await service.getState()).signInPending, "sign-in");
  assert.equal((await service.getState()).signedIn, true);
}

const edit = (service: Service, params: Record<string, unknown>, sessionId = "session-1") =>
  service.editForAgent({ requestId: `r-${Math.random()}`, sessionId, workspace, ...params } as never);

beforeEach(async () => {
  fake = new FakeGoogleWorkspace();
  await fake.start();
  fake.editDocs.set(DOC, { title: "Plan", revision: 1, text: "Intro paragraph.\nOld second paragraph.\nClosing line.\n" });
  fake.editSheets.set(SHEET, { name: "Budget", version: 7, range: "Sheet1!A1:A3", cells: [["10"], ["32"], [""]] });
  fake.editDecks.set(DECK, { title: "Deck", revision: 1, shapes: [{ slide: "s1", objectId: "title1", text: "Q3 review" }, { slide: "s2", objectId: "body2", text: "Old bullet" }] });
  dir = await mkdtemp(join(tmpdir(), "orv-gw-edit-"));
  stored = new Map();
});
afterEach(async () => {
  fake.stop();
  await rm(dir, { recursive: true, force: true });
});

test("a file Orvlet was never given answers the picker message; picking it with the Picker grants access and records it", async () => {
  const service = makeService();
  await signIn(service);
  const before = await service.checkFileAccess({ file: docLink });
  assert.equal(before.ok, false);
  assert.equal(before.ok === false && before.code, "pickerNeeded");
  assert.match(before.ok === false ? before.message : "", /file picker/u);
  const read = await edit(service, { action: "read", file: docLink });
  assert.equal(read.ok, false);
  assert.equal(read.ok === false && read.code, "pickerNeeded", "Docs 403 is reported as open-with-the-picker");

  await assert.rejects(service.beginFilePick(), /project number and browser API key/u, "no Picker without the user's own key");
  await assert.rejects(service.savePicker({ appId: "12ab" }), /digits/u);
  const saved = await service.savePicker({ appId: fake.pickerAppId, developerKey: fake.pickerDeveloperKey });
  assert.equal(saved.pickerAppId, fake.pickerAppId);
  assert.equal(saved.hasPickerKey, true);
  assert.equal(stored.get(GOOGLE_WORKSPACE_PICKER_KEY), fake.pickerDeveloperKey);
  assert.equal(JSON.stringify(saved).includes(fake.pickerDeveloperKey), false, "the key is never in state");
  const settingsText = await readFile(join(dir, "google-workspace", "settings.json"), "utf8");
  assert.equal(settingsText.includes(fake.pickerDeveloperKey), false, "the key is never in the settings file");

  fake.pickerChoice = DOC;
  const start = await service.beginFilePick();
  assert.equal(start.followed, true);
  assert.match(start.pickUrl, /^http:\/\/127\.0\.0\.1:\d+\/pick\/[A-Za-z0-9_-]{40,}$/u);
  assert.equal(start.pickUrl.includes(fake.currentAccessToken), false, "the access token is never in the URL");
  const state = await until(async () => {
    const next = await service.getState();
    return !next.filePickPending && next.pickedFiles?.length ? next : undefined;
  }, "pick");
  assert.deepEqual(state.pickedFiles?.map(({ fileId, kind, name }) => ({ fileId, kind, name })), [{ fileId: DOC, kind: "document", name: "Plan" }]);
  assert.deepEqual(fake.pickerLoads.map(({ tokenMatches, developerKey, appId, secondLoadStatus }) => ({ tokenMatches, developerKey, appId, secondLoadStatus })), [
    { tokenMatches: true, developerKey: fake.pickerDeveloperKey, appId: fake.pickerAppId, secondLoadStatus: 410 },
  ]);
  assert.deepEqual(fake.pickerLoads[0]!.mimeTypes, ["application/vnd.google-apps.document", "application/vnd.google-apps.spreadsheet", "application/vnd.google-apps.presentation"]);

  const after = await service.checkFileAccess({ file: docLink });
  assert.deepEqual(after, { ok: true, fileId: DOC, kind: "document", name: "Plan" });
});

test("read, propose, describe and apply a Docs paragraph; the proposal is single-use and reads back", async () => {
  const service = makeService();
  await signIn(service);
  fake.granted.add(DOC);
  const read = await edit(service, { action: "read", file: docLink, paragraphs: { from: 2, to: 2 } });
  assert.equal(read.ok, true);
  assert.deepEqual(read.ok && read.action === "read" ? read.read.items : null, [{ location: "Paragraph 2", text: "Old second paragraph.", paragraph: 2 }]);
  const writesBefore = fake.log.filter((entry) => entry.path.endsWith(":batchUpdate")).length;
  const proposed = await edit(service, { action: "propose", file: docLink, paragraphs: { from: 2, to: 2 }, edits: { paragraphs: [{ paragraph: 2, text: "A clearer second paragraph." }] } });
  assert.equal(proposed.ok && proposed.action, "propose");
  if (!proposed.ok || proposed.action !== "propose") throw new Error("no proposal");
  const { proposal } = proposed;
  assert.equal(proposal.account, "owner@example.com");
  assert.equal(proposal.title, "Plan");
  assert.deepEqual(proposal.diff, [{ location: "Paragraph 2", before: "Old second paragraph.", after: "A clearer second paragraph." }]);
  assert.equal(fake.log.filter((entry) => entry.path.endsWith(":batchUpdate")).length, writesBefore, "proposing writes nothing");

  const described = await edit(service, { action: "describe", proposalDigest: proposal.proposalDigest });
  assert.deepEqual(described, { ok: true, action: "describe", proposal });
  const otherTask = await edit(service, { action: "describe", proposalDigest: proposal.proposalDigest }, "session-2");
  assert.equal(otherTask.ok === false && otherTask.code, "superseded", "another task cannot use this proposal");

  const tampered = await edit(service, { action: "apply", proposalDigest: proposal.proposalDigest, shownDiff: [{ ...proposal.diff[0]!, after: "Something else" }] });
  assert.equal(tampered.ok === false && tampered.code, "notApproved", "a diff the card did not show is refused");
  assert.equal(fake.editDocs.get(DOC)!.text.includes("Old second paragraph."), true);

  const applied = await edit(service, { action: "apply", proposalDigest: proposal.proposalDigest, shownDiff: proposal.diff });
  assert.deepEqual(applied, { ok: true, action: "apply", applied: { revision: "rev-2", readbackMatches: true } });
  assert.equal(fake.editDocs.get(DOC)!.text, "Intro paragraph.\nA clearer second paragraph.\nClosing line.\n");
  const again = await edit(service, { action: "apply", proposalDigest: proposal.proposalDigest, shownDiff: proposal.diff });
  assert.equal(again.ok === false && again.code, "superseded", "one approval, one write");
});

test("a newer proposal for the same file invalidates the earlier one; a concurrent change answers stale", async () => {
  const service = makeService();
  await signIn(service);
  fake.granted.add(DOC);
  const first = await edit(service, { action: "propose", file: docLink, edits: { paragraphs: [{ paragraph: 1, text: "First idea." }] } });
  const second = await edit(service, { action: "propose", file: docLink, edits: { paragraphs: [{ paragraph: 1, text: "Second idea." }] } });
  if (!first.ok || first.action !== "propose" || !second.ok || second.action !== "propose") throw new Error("no proposals");
  assert.notEqual(first.proposal.proposalDigest, second.proposal.proposalDigest);
  const old = await edit(service, { action: "apply", proposalDigest: first.proposal.proposalDigest, shownDiff: first.proposal.diff });
  assert.equal(old.ok === false && old.code, "superseded", "the replaced proposal's approval no longer applies");
  assert.ok(fake.editDocs.get(DOC)!.text.startsWith("Intro paragraph."));

  // Someone else edits the document after the proposal was made.
  fake.editDocs.get(DOC)!.text = "Someone else typed.\n" + fake.editDocs.get(DOC)!.text;
  fake.editDocs.get(DOC)!.revision += 1;
  const stale = await edit(service, { action: "apply", proposalDigest: second.proposal.proposalDigest, shownDiff: second.proposal.diff });
  assert.equal(stale.ok === false && stale.code, "stale");
  assert.ok(fake.editDocs.get(DOC)!.text.startsWith("Someone else typed.\nIntro paragraph."), "the other change is intact");
});

test("Sheets and Slides selections propose and apply; wrong selections are refused before any write", async () => {
  const service = makeService();
  await signIn(service);
  fake.granted.add(SHEET);
  fake.granted.add(DECK);
  const sheetLink = `https://docs.google.com/spreadsheets/d/${SHEET}/edit#gid=0`;
  const noRange = await edit(service, { action: "read", file: sheetLink });
  assert.equal(noRange.ok === false && noRange.code, "invalid");
  const sheetRead = await edit(service, { action: "read", file: sheetLink, range: "Sheet1!A1:A3" });
  assert.equal(sheetRead.ok && sheetRead.action === "read" && sheetRead.read.title, "Budget");
  const sheetProposal = await edit(service, { action: "propose", file: sheetLink, range: "Sheet1!A1:A3", edits: { values: [["10"], ["32"], ["=SUM(A1:A2)"]] } });
  if (!sheetProposal.ok || sheetProposal.action !== "propose") throw new Error("no sheet proposal");
  assert.deepEqual(sheetProposal.proposal.diff, [{ location: "A3", before: "", after: "=SUM(A1:A2)" }]);
  const sheetApplied = await edit(service, { action: "apply", proposalDigest: sheetProposal.proposal.proposalDigest, shownDiff: sheetProposal.proposal.diff });
  assert.equal(sheetApplied.ok && sheetApplied.action === "apply" && sheetApplied.applied.readbackMatches, true);
  assert.equal(fake.editSheets.get(SHEET)!.cells[2]![0], "=SUM(A1:A2)");

  const deckLink = `https://docs.google.com/presentation/d/${DECK}/edit`;
  const wrong = await edit(service, { action: "propose", file: deckLink, slides: { from: 2, to: 2 }, edits: { paragraphs: [{ paragraph: 1, text: "x" }] } });
  assert.equal(wrong.ok === false && wrong.code, "invalid");
  const deckProposal = await edit(service, { action: "propose", file: deckLink, slides: { from: 2, to: 2 }, edits: { shapes: [{ objectId: "body2", text: "Revenue up 12%" }] } });
  if (!deckProposal.ok || deckProposal.action !== "propose") throw new Error("no deck proposal");
  assert.deepEqual(deckProposal.proposal.diff, [{ location: "Slide 2 · body2", before: "Old bullet", after: "Revenue up 12%" }]);
  const deckApplied = await edit(service, { action: "apply", proposalDigest: deckProposal.proposal.proposalDigest, shownDiff: deckProposal.proposal.diff });
  assert.deepEqual(deckApplied, { ok: true, action: "apply", applied: { revision: "srev-2", readbackMatches: true } });
  assert.equal(fake.editDecks.get(DECK)!.shapes[1]!.text, "Revenue up 12%");
});

test("remote workspaces, Work offline and a missing sign-in are refused without contacting Google", async () => {
  let offline = false;
  const service = makeService({ offline: () => offline });
  const notConnected = await edit(service, { action: "read", file: docLink });
  assert.equal(notConnected.ok === false && notConnected.code, "notConnected");
  await signIn(service);
  fake.granted.add(DOC);
  const requests = fake.log.length;
  const remote = await service.editForAgent({ requestId: "r", sessionId: "s", workspace: { ...workspace, remoteSessionId: "remote-1" }, action: "read", file: docLink } as never);
  assert.equal(remote.ok === false && remote.code, "workspace");
  offline = true;
  const off = await edit(service, { action: "read", file: docLink });
  assert.equal(off.ok === false && off.code, "offline");
  assert.equal(fake.log.length, requests, "nothing was sent");
});

test("a task keeps at most the newest proposals (one per file); the oldest is dropped", async () => {
  const service = makeService();
  await signIn(service);
  const digests: string[] = [];
  for (let i = 0; i < GOOGLE_EDIT_PROPOSALS_PER_TASK + 1; i += 1) {
    const id = `doc1657cap${String(i).padStart(12, "0")}`;
    fake.editDocs.set(id, { title: `Doc ${i}`, revision: 1, text: "Line.\n" });
    fake.granted.add(id);
    const result = await edit(service, { action: "propose", file: `document:${id}`, edits: { paragraphs: [{ paragraph: 1, text: `Variant ${i}` }] } });
    assert.ok(result.ok && result.action === "propose", JSON.stringify(result));
    if (result.ok && result.action === "propose") digests.push(result.proposal.proposalDigest);
  }
  assert.equal(new Set(digests).size, GOOGLE_EDIT_PROPOSALS_PER_TASK + 1);
  assert.equal((await edit(service, { action: "describe", proposalDigest: digests[1]! })).ok, true, "the newest proposals are kept");
  assert.equal((await edit(service, { action: "describe", proposalDigest: digests.at(-1)! })).ok, true);
  const oldest = await edit(service, { action: "describe", proposalDigest: digests[0]! });
  assert.equal(oldest.ok === false && oldest.code, "superseded", "the oldest is dropped past the cap");
});

test("the Picker page is served once, refuses a wrong state, records only Docs/Sheets/Slides and closes on timeout", async () => {
  const page = await startGooglePickerPage({ accessToken: "token-1", developerKey: "AIzaFakeBrowserKey0123456789abcdef", appId: "123456789012", scriptUrl: `${fake.base}/picker/api.js` });
  const url = new URL(page.pageUrl);
  const first = await fetch(url);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("cache-control"), "no-store");
  const csp = first.headers.get("content-security-policy") ?? "";
  assert.match(csp, /script-src 'nonce-[^']+'/u);
  assert.match(csp, /default-src 'none'/u);
  const html = await first.text();
  assert.match(html, /id="picker-config"/u);
  assert.equal((await fetch(url)).status, 410, "a second load is refused");
  const wrongHost = await fetch(`http://localhost:${url.port}${url.pathname}`);
  assert.equal(wrongHost.status, 404);
  const badState = await fetch(new URL("/picked", url), { method: "POST", body: JSON.stringify({ state: "wrong", docs: [{ id: DOC, mimeType: "application/vnd.google-apps.document", name: "x" }] }) });
  assert.equal(badState.status, 400);
  const config = JSON.parse(/<script type="application\/json" id="picker-config">([\s\S]*?)<\/script>/u.exec(html)![1]!);
  const notEditable = await fetch(new URL("/picked", url), { method: "POST", body: JSON.stringify({ state: config.state, docs: [{ id: DOC, mimeType: "application/pdf", name: "x" }] }) });
  assert.equal(notEditable.status, 400, "a PDF or folder is not an editable pick");
  const ok = await fetch(new URL("/picked", url), { method: "POST", body: JSON.stringify({ state: config.state, docs: [{ id: DOC, mimeType: "application/vnd.google-apps.document", name: "Plan" }] }) });
  assert.equal(ok.status, 200);
  assert.deepEqual(await page.picked, [{ id: DOC, mimeType: "application/vnd.google-apps.document", name: "Plan" }]);
  assert.equal(parsePickedDocuments([{ id: "short", mimeType: "application/vnd.google-apps.document" }]), undefined);

  const timed = await startGooglePickerPage({ accessToken: "t", developerKey: "AIzaFakeBrowserKey0123456789abcdef", appId: "123456789012", timeoutMs: 50 });
  await assert.rejects(timed.picked, /timed out/u);
});

test("the composer reference parses back to the same file and selection", () => {
  const reference = tryParseGoogleFileReference(docLink)!;
  assert.equal(formatGoogleSelectionReference(reference, { paragraphs: { from: 2, to: 4 } }, "Plan"), `Google Doc "Plan" ${docLink}, paragraphs 2-4`);
  assert.deepEqual(tryParseGoogleFileReference(`https://docs.google.com/spreadsheets/d/${SHEET}/edit#gid=0`), { kind: "spreadsheet", fileId: SHEET });
  assert.equal(tryParseGoogleFileReference("https://evil.example/document/d/xxxxxxxxxxxx"), undefined);
});
