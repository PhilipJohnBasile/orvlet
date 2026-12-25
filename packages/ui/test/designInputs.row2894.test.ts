import assert from "node:assert/strict";
import test from "node:test";
import { buildDesignInputRequest, classifyDesignInput, toDesignInput } from "../src/design-canvas/designInputRequest.js";

test("files classify by extension", () => {
  assert.equal(classifyDesignInput("a/Shot.PNG"), "image");
  assert.equal(classifyDesignInput("brief.docx"), "document");
  assert.equal(classifyDesignInput("deck.pptx"), "document");
  assert.equal(classifyDesignInput("data.xlsx"), "document");
  assert.equal(classifyDesignInput("notes.txt"), null);
});

test("workspace files become relative paths, others stay absolute", () => {
  assert.deepEqual(toDesignInput("/w/ws/docs/brief.docx", "/w/ws/"), { kind: "document", path: "docs/brief.docx", name: "brief.docx", insideWorkspace: true });
  assert.equal(toDesignInput("/other/x.png", "/w/ws")?.insideWorkspace, false);
  assert.equal(toDesignInput("/w/ws/../x.png", "/w/ws")?.insideWorkspace, false);
  assert.equal(toDesignInput("/w/ws/a.exe", "/w/ws"), null);
});

test("the request names images and documents and the target", () => {
  const image = toDesignInput("/w/ws/shot.png", "/w/ws");
  const doc = toDesignInput("/w/ws/spec.xlsx", "/w/ws");
  assert.ok(image && doc);
  const text = buildDesignInputRequest([image, doc], "design/prototype-1.html", "  make it calm ");
  assert.match(text, /image-read tool[^\n]*\n- shot\.png/u);
  assert.match(text, /Read tool[^\n]*12000 characters[^\n]*\n- spec\.xlsx/u);
  assert.match(text, /prototype design\/prototype-1\.html, editing the file in place/u);
  assert.match(text, /Notes from the user: make it calm/u);
  assert.match(buildDesignInputRequest([image], null, ""), /Create a new prototype file under design\//u);
});
