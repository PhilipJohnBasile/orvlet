// Row 1528: local design document round trip (specs/design-round-trip-row-1528.md).
import assert from "node:assert/strict";
import test from "node:test";
import {
  applyDesignRevision,
  createDesignRevision,
  DesignRoundTripError,
  exportDesignDocument,
} from "../packages/shared/src/design-round-trip.ts";

const SOURCE = [
  "<!doctype html>",
  "<html><body>",
  '<main id="page" style="display: block; padding: 8px">',
  '<h1 id="headline" style="color: red">Old headline</h1>',
  '<p id="lede">First paragraph.</p>',
  '<div id="card"><span id="card-label">Card</span></div>',
  "</main>",
  "</body></html>",
  "",
].join("\n");

test("export carries stable ids resolvable to source locations", () => {
  const doc = exportDesignDocument("design/prototype-1.html", SOURCE);
  assert.equal(doc.format, "orvlet-design-document/1");
  assert.deepEqual(
    doc.elements.map((element) => element.id),
    ["page", "headline", "lede", "card", "card-label"],
  );
  const headline = doc.elements.find((element) => element.id === "headline")!;
  assert.equal(headline.tag, "h1");
  assert.equal(headline.text, "Old headline");
  assert.deepEqual(headline.style, [{ property: "color", value: "red" }]);
  // The recorded offsets resolve back into the source.
  assert.equal(SOURCE.slice(headline.source.contentStart, headline.source.contentEnd), "Old headline");
  assert.match(SOURCE.slice(headline.source.tagStart, headline.source.contentStart), /^<h1 id="headline"/u);
  assert.equal(headline.editableText, true);
  assert.equal(doc.elements.find((element) => element.id === "card")!.editableText, false);
});

test("a text and style revision changes exactly the mapped source and round-trips as a fixed point", () => {
  const doc = exportDesignDocument("design/prototype-1.html", SOURCE);
  const revision = createDesignRevision(doc, [
    { elementId: "headline", text: "New headline", style: [{ property: "color", value: "blue" }, { property: "font-size", value: "32px" }] },
    { elementId: "lede", style: [{ property: "margin-top", value: "12px" }] },
    { elementId: "page", style: [{ property: "padding", value: null }] },
  ]);
  const applied = applyDesignRevision(SOURCE, revision);
  assert.deepEqual(applied.applied, ["headline", "lede", "page"]);

  // Diff-asserted: removing the three named elements' changed spans leaves identical source.
  const strip = (text: string) =>
    text
      .replace(/<main id="page" style="[^"]*">/u, '<main id="page">')
      .replace(/<h1 id="headline" style="[^"]*">[^<]*<\/h1>/u, '<h1 id="headline"></h1>')
      .replace(/<p id="lede"(?: style="[^"]*")?>/u, '<p id="lede">');
  assert.equal(strip(applied.source), strip(SOURCE), "source outside the named elements changed");

  assert.match(applied.source, /<h1 id="headline" style="color: blue; font-size: 32px">New headline<\/h1>/u);
  assert.match(applied.source, /<p id="lede" style="margin-top: 12px">First paragraph\.<\/p>/u);
  assert.match(applied.source, /<main id="page" style="display: block">/u);

  // Fixed point: re-exporting the applied source yields the same ids and the revision's values,
  // and applying the same-valued revision against the new export changes nothing.
  const reexported = exportDesignDocument("design/prototype-1.html", applied.source);
  assert.deepEqual(
    reexported.elements.map((element) => element.id),
    doc.elements.map((element) => element.id),
  );
  const headline = reexported.elements.find((element) => element.id === "headline")!;
  assert.equal(headline.text, "New headline");
  assert.deepEqual(headline.style, [
    { property: "color", value: "blue" },
    { property: "font-size", value: "32px" },
  ]);
  const again = applyDesignRevision(
    applied.source,
    createDesignRevision(reexported, [{ elementId: "headline", text: "New headline", style: [{ property: "color", value: "blue" }] }]),
  );
  assert.equal(again.source, applied.source);
});

test("a revision based on a stale source hash is refused", () => {
  const doc = exportDesignDocument("design/prototype-1.html", SOURCE);
  const revision = createDesignRevision(doc, [{ elementId: "headline", text: "Other" }]);
  const drifted = SOURCE.replace("First paragraph.", "Edited meanwhile.");
  assert.throws(() => applyDesignRevision(drifted, revision), DesignRoundTripError);
  assert.throws(() => applyDesignRevision(drifted, revision), /changed since this design revision was made/u);
});

test("duplicate ids, unknown elements and text edits on container elements are refused", () => {
  assert.throws(
    () => exportDesignDocument("x.html", '<p id="a">1</p><p id="a">2</p>'),
    /More than one element has the id "a"/u,
  );
  const doc = exportDesignDocument("design/prototype-1.html", SOURCE);
  assert.throws(() => createDesignRevision(doc, [{ elementId: "nope", text: "x" }]), /no element #nope/u);
  assert.throws(() => createDesignRevision(doc, [{ elementId: "card", text: "x" }]), /contains other elements/u);
});

test("editing a text element inside an id'd container applies; the container's style is still verified", () => {
  const doc = exportDesignDocument("design/prototype-1.html", SOURCE);
  const applied = applyDesignRevision(SOURCE, createDesignRevision(doc, [{ elementId: "card-label", text: "Card title" }]));
  assert.equal(applied.source, SOURCE.replace('<span id="card-label">Card</span>', '<span id="card-label">Card title</span>'));
  const reexported = exportDesignDocument("design/prototype-1.html", applied.source);
  assert.equal(reexported.elements.find((element) => element.id === "card")!.text, "Card title");
  assert.deepEqual(
    reexported.elements.find((element) => element.id === "page")!.style,
    doc.elements.find((element) => element.id === "page")!.style,
  );
});
