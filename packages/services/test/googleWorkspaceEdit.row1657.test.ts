// Run with: pnpm exec tsx --test packages/services/test/googleWorkspaceEdit.row1657.test.ts
// Row 1657 (specs/google-workspace-in-place-edit.md) against a loopback Google Workspace double that
// follows the public Docs v1, Sheets v4, Slides v1 and Drive v3 request and response shapes used:
// a selected paragraph is rewritten only after approval, a Sheets range edit writes formulas, a
// concurrent revision refuses the edit, and the read-back matches. No real Google account is used.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  applyApprovedGoogleEdit,
  GoogleEditError,
  parseGoogleFileReference,
  proposeDocEdits,
  proposeSheetEdits,
  proposeSlidesEdits,
  readDocSelection,
  readSheetSelection,
  readSlidesSelection,
  type GoogleEditTransport,
} from "../src/google-workspace/googleWorkspaceEdit.ts";

const TOKEN = "ya29.test-access-token";
const DOC = "doc1234567890abcdef";
const SHEET = "sheet1234567890abcdef";
const DECK = "deck1234567890abcdef";

async function startGoogleDouble() {
  const doc = { title: "Plan", revision: 1, text: "Intro paragraph.\nOld second paragraph.\nClosing line.\n" };
  const sheet: Record<string, string> = { A1: "10", A2: "32", A3: "" };
  let sheetVersion = 7;
  const deck = { revision: 1, shapes: [{ slide: "s1", objectId: "title1", text: "Q3 review" }, { slide: "s2", objectId: "body2", text: "Old bullet" }] };
  const calls: string[] = [];
  const read = async (request: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    return text ? JSON.parse(text) : undefined;
  };
  const docJson = () => {
    let index = 1;
    const content = doc.text
      .split(/(?<=\n)/u)
      .filter(Boolean)
      .map((line) => {
        const element = { startIndex: index, endIndex: index + line.length, paragraph: { elements: [{ textRun: { content: line } }] } };
        index += line.length;
        return element;
      });
    return { documentId: DOC, title: doc.title, revisionId: `rev-${doc.revision}`, body: { content: [{ endIndex: 1, sectionBreak: {} }, ...content] } };
  };
  const server = createServer(async (request, response) => {
    const send = (status: number, value: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(value));
    };
    if (request.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: { code: 401, message: "Request had invalid authentication credentials." } });
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const body = await read(request);
    calls.push(`${request.method} ${url.pathname}`);
    // Docs v1
    if (url.pathname === `/docs/v1/documents/${DOC}` && request.method === "GET") return send(200, docJson());
    if (url.pathname === `/docs/v1/documents/${DOC}:batchUpdate` && request.method === "POST") {
      if (body.writeControl?.requiredRevisionId !== `rev-${doc.revision}`) {
        return send(400, { error: { code: 400, status: "INVALID_ARGUMENT", message: `The required revision ID ${body.writeControl?.requiredRevisionId} does not match the latest revision.` } });
      }
      for (const item of body.requests) {
        if (item.deleteContentRange) {
          const { startIndex, endIndex } = item.deleteContentRange.range;
          doc.text = doc.text.slice(0, startIndex - 1) + doc.text.slice(endIndex - 1);
        } else if (item.insertText) {
          const at = item.insertText.location.index - 1;
          doc.text = doc.text.slice(0, at) + item.insertText.text + doc.text.slice(at);
        }
      }
      doc.revision += 1;
      return send(200, { documentId: DOC, replies: body.requests.map(() => ({})), writeControl: { requiredRevisionId: `rev-${doc.revision}` } });
    }
    // Drive v3
    if (url.pathname === `/drive/v3/files/${SHEET}` && url.searchParams.get("fields") === "version") return send(200, { version: String(sheetVersion) });
    // Sheets v4
    if (url.pathname.startsWith(`/sheets/v4/spreadsheets/${SHEET}/values/`) && request.method === "GET") {
      assert.equal(url.searchParams.get("valueRenderOption"), "FORMULA");
      return send(200, { range: "Sheet1!A1:A3", majorDimension: "ROWS", values: [[sheet.A1], [sheet.A2], [sheet.A3]] });
    }
    if (url.pathname === `/sheets/v4/spreadsheets/${SHEET}/values:batchUpdate` && request.method === "POST") {
      assert.equal(body.valueInputOption, "USER_ENTERED");
      const values = body.data[0].values as string[][];
      values.forEach((row, r) => row.forEach((value, c) => (sheet[`${String.fromCharCode(65 + c)}${r + 1}`] = value)));
      sheetVersion += 1;
      return send(200, { spreadsheetId: SHEET, totalUpdatedCells: values.flat().length });
    }
    // Slides v1
    if (url.pathname === `/slides/v1/presentations/${DECK}` && request.method === "GET") {
      return send(200, {
        presentationId: DECK,
        title: "Deck",
        revisionId: `srev-${deck.revision}`,
        slides: deck.shapes.map((shape) => ({
          objectId: shape.slide,
          pageElements: [{ objectId: shape.objectId, shape: { text: { textElements: [{ paragraphMarker: {} }, { textRun: { content: `${shape.text}\n` } }] } } }],
        })),
      });
    }
    if (url.pathname === `/slides/v1/presentations/${DECK}:batchUpdate` && request.method === "POST") {
      if (body.writeControl?.requiredRevisionId !== `srev-${deck.revision}`) return send(400, { error: { code: 400, message: "The required revision ID does not match." } });
      for (const item of body.requests) {
        const shape = deck.shapes.find((candidate) => candidate.objectId === (item.deleteText ?? item.insertText).objectId)!;
        if (item.deleteText) shape.text = "";
        if (item.insertText) shape.text = item.insertText.text + shape.text;
      }
      deck.revision += 1;
      return send(200, { presentationId: DECK, writeControl: { requiredRevisionId: `srev-${deck.revision}` } });
    }
    return send(404, { error: { code: 404, message: "Requested entity was not found." } });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const transport: GoogleEditTransport = {
    accessToken: async () => TOKEN,
    endpoints: { docs: `${origin}/docs/v1`, sheets: `${origin}/sheets/v4`, slides: `${origin}/slides/v1`, drive: `${origin}/drive/v3` },
  };
  return {
    transport,
    doc,
    sheet,
    deck,
    calls,
    bumpSheet: () => (sheetVersion += 1),
    close: () => server.close(),
  };
}

test("links parse to the file kind; other links are refused", () => {
  assert.deepEqual(parseGoogleFileReference(`https://docs.google.com/document/d/${DOC}/edit#heading=h.1`), { kind: "document", fileId: DOC });
  assert.deepEqual(parseGoogleFileReference(`https://docs.google.com/spreadsheets/d/${SHEET}/edit`), { kind: "spreadsheet", fileId: SHEET });
  assert.throws(() => parseGoogleFileReference("https://example.com/document/d/x"), GoogleEditError);
});

test("a selected paragraph is rewritten only after approval and reads back", async (t) => {
  const google = await startGoogleDouble();
  t.after(() => google.close());
  const selection = await readDocSelection(google.transport, DOC, { from: 1, to: 1 });
  assert.deepEqual(selection.paragraphs.map((item) => item.text), ["Old second paragraph."]);
  const proposal = proposeDocEdits(selection, [{ paragraph: 1, text: "A clearer second paragraph." }]);
  assert.deepEqual(proposal.diff, [{ location: "Paragraph 2", before: "Old second paragraph.", after: "A clearer second paragraph." }]);
  await assert.rejects(applyApprovedGoogleEdit(google.transport, proposal, null), (error: unknown) => error instanceof GoogleEditError && error.code === "notApproved");
  assert.equal(google.calls.filter((call) => call.includes("batchUpdate")).length, 0, "nothing written before approval");
  const result = await applyApprovedGoogleEdit(google.transport, proposal, { proposalDigest: proposal.digest });
  assert.deepEqual(result, { revision: "rev-2", readbackMatches: true });
  assert.equal(google.doc.text, "Intro paragraph.\nA clearer second paragraph.\nClosing line.\n");
});

test("a concurrent document change refuses the stale edit", async (t) => {
  const google = await startGoogleDouble();
  t.after(() => google.close());
  const selection = await readDocSelection(google.transport, DOC);
  const proposal = proposeDocEdits(selection, [{ paragraph: 0, text: "New intro." }]);
  google.doc.text = "Someone else typed.\n" + google.doc.text;
  google.doc.revision += 1;
  await assert.rejects(
    applyApprovedGoogleEdit(google.transport, proposal, { proposalDigest: proposal.digest }),
    (error: unknown) => error instanceof GoogleEditError && error.code === "stale",
  );
  assert.ok(google.doc.text.startsWith("Someone else typed.\nIntro paragraph."), "the concurrent text is untouched");
});

test("a Sheets range edit writes formulas as entered; a changed version refuses it", async (t) => {
  const google = await startGoogleDouble();
  t.after(() => google.close());
  const selection = await readSheetSelection(google.transport, SHEET, "Sheet1!A1:A3");
  const proposal = proposeSheetEdits(selection, [["10"], ["32"], ["=SUM(A1:A2)"]]);
  assert.deepEqual(proposal.diff, [{ location: "A3", before: "", after: "=SUM(A1:A2)" }]);
  const result = await applyApprovedGoogleEdit(google.transport, proposal, { proposalDigest: proposal.digest });
  assert.equal(result.readbackMatches, true);
  assert.equal(google.sheet.A3, "=SUM(A1:A2)");

  const again = await readSheetSelection(google.transport, SHEET, "Sheet1!A1:A3");
  const stale = proposeSheetEdits(again, [["11"], ["32"], ["=SUM(A1:A2)"]]);
  google.bumpSheet();
  await assert.rejects(
    applyApprovedGoogleEdit(google.transport, stale, { proposalDigest: stale.digest }),
    (error: unknown) => error instanceof GoogleEditError && error.code === "stale",
  );
  assert.equal(google.sheet.A1, "10");
});

test("a Slides text box edit applies with a revision check and reads back", async (t) => {
  const google = await startGoogleDouble();
  t.after(() => google.close());
  const selection = await readSlidesSelection(google.transport, DECK, { from: 1, to: 1 });
  assert.deepEqual(selection.shapes.map((shape) => shape.objectId), ["body2"]);
  const proposal = proposeSlidesEdits(selection, [{ objectId: "body2", text: "Revenue up 12%" }]);
  const tampered = { ...proposal, request: { ...proposal.request, requests: [] } };
  await assert.rejects(applyApprovedGoogleEdit(google.transport, tampered, { proposalDigest: proposal.digest }), /Approve/u);
  const result = await applyApprovedGoogleEdit(google.transport, proposal, { proposalDigest: proposal.digest });
  assert.deepEqual(result, { revision: "srev-2", readbackMatches: true });
  assert.equal(google.deck.shapes[1]!.text, "Revenue up 12%");
});

test("a missing token is refused without retries", async (t) => {
  const google = await startGoogleDouble();
  t.after(() => google.close());
  await assert.rejects(
    readDocSelection({ ...google.transport, accessToken: async () => "wrong" }, DOC),
    (error: unknown) => error instanceof GoogleEditError && error.code === "unauthorized",
  );
  assert.equal(google.calls.length, 0);
});
