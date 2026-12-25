import assert from "node:assert/strict";
import test from "node:test";
import { linkImportSummary, linkResultText, parseLinkList } from "../src/settings/knowledge/knowledgeLinkImportModel.js";

test("a pasted list becomes distinct links in the order typed", () => {
  assert.deepEqual(parseLinkList("https://a.example/x\n\n https://b.example/y , https://a.example/x\nhttps://c.example/z "), [
    "https://a.example/x",
    "https://b.example/y",
    "https://c.example/z",
  ]);
  assert.deepEqual(parseLinkList("   \n"), []);
});

test("each result reads as one line and the summary counts them", () => {
  const results = [
    { url: "https://a.example/", status: "saved", kind: "html", path: "a.md", bytes: 190 },
    { url: "https://a.example/r.pdf", status: "saved", kind: "pdf", path: "r.pdf", bytes: 13264 },
    { url: "https://a.example/nope", status: "failed", reason: "The server answered 404." },
  ] as const;
  assert.equal(linkResultText(results[0]), "Saved as Web page (190 B)");
  assert.equal(linkResultText(results[1]), "Saved as PDF (13.0 KB)");
  assert.equal(linkResultText(results[2]), "Failed: The server answered 404.");
  assert.equal(linkImportSummary(results), "2 saved, 1 failed");
});
