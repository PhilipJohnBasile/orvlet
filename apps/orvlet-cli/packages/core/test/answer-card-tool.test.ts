// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/answer-card-tool.test.ts
// AnswerCard (specs/intelligent-answers.md, "Constrained card generation"): what the handler refuses
// and what it leaves to the renderer's parser. Nothing is reshaped or filled in.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { answerCardToolEntry, formatAnswerCardModelContent } from "../src/tool/handlers/answer-card.ts";

const fixture = new URL("../../../../../tests/fixtures/career-card.jsonl", import.meta.url);

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), "answer-card-"));
  await mkdir(join(root, "career"));
  await writeFile(join(root, "career/cv.md"), "# Jordan\n\nBuilt Python services for five years.\nLed a team of three engineers.\n");
  return root;
}

const call = (card: unknown, workspaceRoot: string) =>
  answerCardToolEntry.handler({ card }, { workspaceRoot } as never) as Promise<{ status: string; type: string; id: string }>;

test("a career card whose references and quotes hold is shown", async () => {
  const root = await workspace();
  try {
    const card = {
      id: "match", type: "career", title: "Match",
      listing: { id: "l1", title: "Backend", checkedOn: "2026-10-13", criteria: [{ id: "c1", text: "Python", kind: "required" }] },
      sources: [{ id: "s1", label: "CV", path: "career/cv.md" }, { id: "s2", label: "Not on disk", path: "career/notes.md" }],
      evidence: [
        { id: "e1", criterion: "c1", source: "s1", quote: "built python  services for five years", uncertainty: "none" },
        // A source that is not a readable project file is not checked here; the workspace reports it on review.
        { id: "e2", criterion: "c1", source: "s2", quote: "anything", uncertainty: "unclear" },
      ],
    };
    const shown = await call(card, root);
    assert.deepEqual(shown, { status: "shown", type: "career", id: "match" });
    assert.match(String(formatAnswerCardModelContent(shown)), /is shown in your answer/u);
    // The fixture card's sources are not files of this project, so only its references are checked.
    const fixtureCard = JSON.parse((await readFile(fixture, "utf8")).trim());
    assert.equal((await call(fixtureCard, root)).status, "shown");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("dangling references, invented quotes and other types are refused with what to fix", async () => {
  const root = await workspace();
  try {
    const base = {
      id: "match", type: "career", title: "Match",
      listing: { id: "l1", title: "Backend", checkedOn: "2026-10-13", criteria: [{ id: "c1", text: "Python", kind: "required" }] },
      sources: [{ id: "s1", label: "CV", path: "career/cv.md" }],
      evidence: [{ id: "e1", criterion: "c1", source: "s1", quote: "Built Python services for five years", uncertainty: "none" }],
    };
    const withEvidence = (change: Record<string, unknown>) => ({ ...base, evidence: [{ ...base.evidence[0], ...change }] });
    await assert.rejects(call(withEvidence({ source: "career/cv.md" }), root), /evidence\.0\.source is "career\/cv\.md", which is not a source id \(s1\); name a source by its id, not its path/u);
    await assert.rejects(call(withEvidence({ criterion: "c9" }), root), /evidence\.0\.criterion is "c9", which is not a listed criterion id \(c1\)/u);
    await assert.rejects(call(withEvidence({ quote: "5+ years of Python microservices" }), root), /evidence\.0\.quote does not appear in career\/cv\.md; copy the words exactly/u);
    await assert.rejects(call({ ...base, id: "9bad" }, root), /card id starts with a letter/u);
    await assert.rejects(call({ ...base, title: " " }, root), /title of 1-120 characters/u);
    await assert.rejects(call({ ...base, listing: { ...base.listing, checkedOn: "soon" } }, root), /listing\.checkedOn/u);
    await assert.rejects(call({ id: "t", type: "table", title: "T" }, root), /career, whatif, places, diagram, scene, board, form, tool card/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a symbolic link out of the project is never read", async () => {
  const root = await workspace();
  const outside = await mkdtemp(join(tmpdir(), "answer-card-outside-"));
  try {
    await writeFile(join(outside, "secret.md"), "nothing quoted here\n");
    await symlink(join(outside, "secret.md"), join(root, "career/link.md"));
    const card = {
      id: "match", type: "career", title: "Match",
      listing: { id: "l1", title: "Backend", checkedOn: "2026-10-13", criteria: [{ id: "c1", text: "Python", kind: "required" }] },
      sources: [{ id: "s1", label: "Link", path: "career/link.md" }],
      evidence: [{ id: "e1", criterion: "c1", source: "s1", quote: "not in the linked file", uncertainty: "unclear" }],
    };
    // Unread, so not refused for its quote: the career workspace checks it when the card is reviewed.
    assert.equal((await call(card, root)).status, "shown");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("a valid what-if card is shown", async () => {
  const root = await workspace();
  try {
    const card = { id: "grow", type: "whatif", title: "Savings", inputs: [{ id: "r", kind: "range", label: "Rate", value: 5, min: 0, max: 10 }], steps: 10, series: [{ label: "B", expression: "r" }] };
    assert.deepEqual(await call(card, root), { status: "shown", type: "whatif", id: "grow" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the row 1464 kinds are shown when their ids and references hold, and refused with what to fix", async () => {
  const root = await workspace();
  try {
    const places = { id: "trip", type: "places", title: "Trip", groups: [{ id: "food", label: "Food" }], places: [{ id: "a", name: "A", lat: 1, lon: 2, group: "food" }, { id: "b", name: "B" }], itinerary: ["a", "b"] };
    assert.equal((await call(places, root)).type, "places");
    await assert.rejects(call({ ...places, itinerary: ["a", "c"] }, root), /itinerary\.1 is "c", which is not a listed place id \(a, b\)/u);
    await assert.rejects(call({ ...places, places: [{ id: "a", name: "A", lat: 1 }] }, root), /places\.0 needs both lat and lon/u);
    await assert.rejects(call({ ...places, places: [{ id: "a", name: "A", group: "museums" }] }, root), /places\.0\.group is "museums", which is not a listed group id \(food\)/u);

    const diagram = { id: "pump", type: "diagram", title: "Pump", parts: [{ id: "body", label: "Body", description: "d", shape: { kind: "rect", x: 10, y: 10, width: 50, height: 50 } }], stages: [{ id: "s1", label: "One", text: "t", parts: ["body"] }] };
    assert.equal((await call(diagram, root)).type, "diagram");
    await assert.rejects(call({ ...diagram, stages: [{ id: "s1", label: "One", text: "t", parts: ["piston"] }] }, root), /stages\.0\.parts\.0 is "piston", which is not a listed part id \(body\)/u);
    await assert.rejects(call({ ...diagram, parts: [diagram.parts[0], diagram.parts[0]] }, root), /parts\.1\.id "body" is used twice/u);

    const scene = { id: "room", type: "scene", title: "Room", regions: [{ id: "wall", label: "Wall", shape: { kind: "rect", x: 8, y: 8, width: 100, height: 100 }, color: "#FFFFFF" }], swatches: [{ id: "a", label: "A", color: "#000000" }, { id: "a", label: "B", color: "#111111" }] };
    await assert.rejects(call(scene, root), /swatches\.1\.id "a" is used twice/u);

    const board = { id: "chairs", type: "board", title: "Chairs", filters: [{ id: "style", label: "Style", options: [{ label: "Modern" }, { label: "Classic" }] }], items: [{ id: "c1", title: "C", caption: "c", image: { src: "images/c.png", alt: "a chair" }, credit: "project", tags: { style: "Modern" } }] };
    assert.equal((await call(board, root)).type, "board");
    await assert.rejects(call({ ...board, items: [{ ...board.items[0], tags: { style: "Rustic" } }] }, root), /items\.0\.tags\.style is "Rustic", which is not an option of that filter \(Modern, Classic\)/u);
    await assert.rejects(call({ ...board, items: [{ ...board.items[0], tags: { color: "Red" } }] }, root), /names the filter "color", which is not a listed filter id \(style\)/u);

    const form = { id: "party", type: "form", title: "Party", fields: [{ id: "guests", kind: "range", label: "Guests", value: 4, min: 1, max: 12 }], outputs: [{ label: "Menu", template: "{guests} guests" }] };
    assert.equal((await call(form, root)).type, "form");
    await assert.rejects(call({ ...form, outputs: [{ label: "Menu", template: "{people} guests" }] }, root), /template placeholder is "people", which is not a listed field id \(guests\)/u);
    await assert.rejects(call({ ...form, outputs: [{ label: "Menu" }] }, root), /outputs\.0 needs exactly one of template or expression/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a what-if card the renderer would refuse is refused with its field errors, so the model can fix it", async () => {
  const root = await workspace();
  try {
    const card = {
      id: "grow",
      type: "whatif",
      title: "Savings",
      inputs: [{ id: "r", kind: "range", label: "Rate", value: 50, min: 0, max: 10 }],
      steps: 10,
      state: [{ id: "b", label: " ", initial: 100, next: ["mul", "b", "missing"] }],
      series: [{ label: "B", expression: "b" }],
    };
    await assert.rejects(call(card, root), (error: Error) => {
      assert.match(error.message, /^The whatif card was not shown: /u);
      assert.match(error.message, /inputs\.0: A field's default must be inside its numeric range/u);
      assert.match(error.message, /state\.0\.label: /u);
      assert.match(error.message, /Fix it and call AnswerCard again\.$/u);
      return true;
    });
    // The same card with its fields fixed is shown.
    const fixed = { ...card, inputs: [{ ...card.inputs[0], value: 5 }], state: [{ id: "b", label: "Balance", initial: 100, next: ["mul", "b", "r"] }] };
    assert.deepEqual(await call(fixed, root), { status: "shown", type: "whatif", id: "grow" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
