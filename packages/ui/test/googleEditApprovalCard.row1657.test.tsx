// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/googleEditApprovalCard.row1657.test.tsx
// Row 1657 (specs/google-workspace-in-place-edit.md): the ApplyGoogleEdit diff approval card reads only
// a runtime-prepared call (digest + the Host's proposal) and shows location, before and after per item;
// the composer's Google file menu builds the one-line reference from a link and a selection.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import { GoogleEditApprovalCard, readGoogleEditApproval } from "../src/google-workspace/GoogleEditApprovalCard.js";
import { buildGoogleFileReference } from "../src/google-workspace/googleFileSelection.js";

const DIGEST = "b".repeat(64);
const proposal = {
  kind: "document",
  fileId: "doc1657aaaaaaaaaaaaaa",
  title: "Plan",
  account: "owner@example.com",
  basedOn: "rev-1",
  diff: [
    { location: "Paragraph 2", before: "Old second paragraph.", after: "A clearer second paragraph." },
    { location: "Paragraph 3", before: "Closing line.", after: "" },
  ],
};

async function withDom<T>(run: (dom: JSDOM) => Promise<T>): Promise<T> {
  const dom = new JSDOM("<div id='root'></div>", { pretendToBeVisual: true });
  const names = ["window", "document", "navigator", "IS_REACT_ACT_ENVIRONMENT", "HTMLElement", "Node"];
  const prior = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  for (const name of names) {
    const value = name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name];
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  try {
    return await run(dom);
  } finally {
    names.forEach((name, index) => {
      const old = prior[index];
      if (old) Object.defineProperty(globalThis, name, old);
      else Reflect.deleteProperty(globalThis, name);
    });
    dom.window.close();
  }
}

test("only a runtime-prepared ApplyGoogleEdit call becomes a diff card", () => {
  assert.equal(readGoogleEditApproval("ApplyGoogleEdit", { proposalDigest: DIGEST }), null, "no proposal: nothing to approve");
  assert.equal(readGoogleEditApproval("ExportGoogleWorkspace", { proposalDigest: DIGEST, proposal }), null);
  assert.equal(readGoogleEditApproval("ApplyGoogleEdit", { proposalDigest: "short", proposal }), null);
  assert.equal(readGoogleEditApproval("ApplyGoogleEdit", { proposalDigest: DIGEST, proposal: { ...proposal, diff: [] } }), null);
  assert.equal(readGoogleEditApproval("ApplyGoogleEdit", { proposalDigest: DIGEST, proposal: { ...proposal, diff: [{ location: "x" }] } }), null, "a malformed line is not shown as a partial card");
  const approval = readGoogleEditApproval("ApplyGoogleEdit", { proposalDigest: DIGEST, proposal });
  assert.equal(approval?.diff.length, 2);
  assert.equal(approval?.proposalDigest, DIGEST);
});

test("the card shows the account, the file, the digest and before/after for every item", async () => {
  await withDom(async (dom) => {
    const approval = readGoogleEditApproval("ApplyGoogleEdit", { proposalDigest: DIGEST, proposal })!;
    const root = createRoot(dom.window.document.getElementById("root")!);
    await act(async () => root.render(createElement(GoogleEditApprovalCard, { approval })));
    const card = dom.window.document.querySelector("[data-testid='google-edit-approval']")!;
    assert.equal(card.getAttribute("data-proposal-digest"), DIGEST);
    assert.match(card.textContent ?? "", /Change 2 items in this Google Doc\?/u);
    assert.equal(dom.window.document.querySelector("[data-testid='google-edit-approval-account']")?.textContent, "owner@example.com");
    assert.equal(dom.window.document.querySelector("[data-testid='google-edit-approval-title']")?.textContent, "Plan");
    assert.equal(dom.window.document.querySelector("[data-testid='google-edit-approval-digest']")?.textContent, DIGEST.slice(0, 12));
    const items = [...dom.window.document.querySelectorAll("[data-testid='google-edit-approval-item']")];
    assert.equal(items.length, 2);
    assert.equal(items[0]!.querySelector("[data-google-edit-location]")?.textContent, "Paragraph 2");
    assert.equal(items[0]!.querySelector("[data-google-edit-diff='before']")?.textContent, "Old second paragraph.");
    assert.equal(items[0]!.querySelector("[data-google-edit-diff='after']")?.textContent, "A clearer second paragraph.");
    assert.equal(items[1]!.querySelector("[data-google-edit-diff='after']")?.textContent, "(empty)", "a deletion says so");
    await act(async () => root.unmount());
  });
});

test("the composer reference: link + selection per kind, with validation", () => {
  const doc = "https://docs.google.com/document/d/doc1657aaaaaaaaaaaaaa/edit";
  const built = buildGoogleFileReference({ link: doc, from: "2", to: "4", range: "" }, "Plan");
  assert.deepEqual(built.ok && built.selection, { paragraphs: { from: 2, to: 4 } });
  assert.equal(built.ok && built.text, `Google Doc "Plan" ${doc}, paragraphs 2-4`);
  const single = buildGoogleFileReference({ link: doc, from: "3", to: "", range: "" });
  assert.deepEqual(single.ok && single.selection, { paragraphs: { from: 3, to: 3 } }, "one number is a one-paragraph selection");
  assert.equal(buildGoogleFileReference({ link: doc, from: "4", to: "2", range: "" }).ok, false);
  assert.equal(buildGoogleFileReference({ link: doc, from: "0", to: "2", range: "" }).ok, false);
  const whole = buildGoogleFileReference({ link: doc, from: "", to: "", range: "" });
  assert.equal(whole.ok && whole.text, `Google Doc ${doc}`);
  const sheet = "https://docs.google.com/spreadsheets/d/sheet1657bbbbbbbbbbbb/edit#gid=0";
  assert.equal(buildGoogleFileReference({ link: sheet, from: "", to: "", range: "" }).ok, false, "Sheets needs a range");
  const ranged = buildGoogleFileReference({ link: sheet, from: "", to: "", range: "Sheet1!A1:C10" });
  assert.equal(ranged.ok && ranged.text, "Google Sheet https://docs.google.com/spreadsheets/d/sheet1657bbbbbbbbbbbb/edit, range Sheet1!A1:C10");
  const deck = buildGoogleFileReference({ link: "presentation:deck1657cccccccccccccc", from: "2", to: "2", range: "" });
  assert.equal(deck.ok && deck.text, "Google Slides https://docs.google.com/presentation/d/deck1657cccccccccccccc/edit, slides 2-2");
  assert.equal(buildGoogleFileReference({ link: "https://example.com/doc", from: "", to: "", range: "" }).ok, false);
});
