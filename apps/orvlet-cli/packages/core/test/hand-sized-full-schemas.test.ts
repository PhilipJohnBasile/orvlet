// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/hand-sized-full-schemas.test.ts
// Hand-sized advertised Full schemas (specs/provider-neutral-models.md, "Prompt size", the
// Full-seed bullet): a call built to each advertised shape passes the executor's own JSON-schema
// validation against that schema and the handler's own runtime validation. The AnswerCard cases
// run the real handler, one card per offered type.
import assert from "node:assert/strict";
import test from "node:test";
import { WhiteboardInputSchema } from "@orvlet/contracts";
import { validateJsonSchemaValue } from "../src/tool/json-schema.ts";
import type { ToolEntry } from "../src/tool/types.ts";
import { answerCardToolEntry } from "../src/tool/handlers/answer-card.ts";
import { askUserQuestionToolEntry } from "../src/tool/handlers/ask-user-question.ts";
import { codeMapToolEntry } from "../src/tool/handlers/code-map.ts";
import { inspectImageToolEntry } from "../src/tool/handlers/inspect-image.ts";
import { notebookEditToolEntry } from "../src/tool/handlers/notebook-edit.ts";
import { todoWriteToolEntry } from "../src/tool/handlers/todo.ts";
import { whiteboardToolEntry } from "../src/tool/handlers/whiteboard.ts";

function advertisedAndRuntime(entry: ToolEntry, input: unknown): void {
  const advertised = validateJsonSchemaValue(input, entry.inputSchema);
  assert.equal(advertised.valid, true, `${entry.metadata.name}: ${advertised.errors.join("; ")}`);
  const runtime = entry.runtimeInputSchema as { safeParse?: (value: unknown) => { success: boolean } } | undefined;
  if (runtime?.safeParse) assert.equal(runtime.safeParse(input).success, true, `${entry.metadata.name} runtime schema`);
}

test("a Whiteboard call in the flattened shape passes both validations", () => {
  const input = {
    action: "apply",
    board: "ideas",
    operations: [
      { op: "addShape", shape: { id: "s1", kind: "rect", x: 10, y: 20, width: 100, height: 50, stroke: "#fff", strokeWidth: 2 } },
      { op: "addShape", shape: { id: "s2", kind: "text", x: 10, y: 90, size: 16, fill: "#ffffff", text: "Hi" } },
      { op: "addShape", shape: { id: "s3", kind: "arrow", x: 1, y: 2, x2: 30, y2: 40, stroke: "#000000", strokeWidth: 1, arrowType: "curve", arrowhead: "arrow" } },
      { op: "updateShape", id: "s1", changes: { x: 12 } },
    ],
  };
  advertisedAndRuntime(whiteboardToolEntry, input);
  // The Whiteboard entry carries no runtimeInputSchema; its handler parses with this schema.
  assert.equal(WhiteboardInputSchema.safeParse(input).success, true);
});

test("CodeMap, AskUserQuestion, InspectImage, NotebookEdit and TodoWrite calls in the advertised shapes validate", () => {
  advertisedAndRuntime(codeMapToolEntry, { action: "packet", task: "Fix the parser", focusFiles: ["src/a.ts"], focusSymbols: ["parse"], budgetTokens: 1024, diagnostics: [{ path: "src/a.ts", line: 3, message: "boom" }] });
  advertisedAndRuntime(codeMapToolEntry, { action: "symbols", query: "parse", limit: 5 });
  advertisedAndRuntime(askUserQuestionToolEntry, {
    questions: [{ question: "Which database?", header: "Database", multiSelect: false, options: [{ label: "SQLite", description: "Local file" }, { label: "Postgres", description: "Server", preview: "psql" }] }],
  });
  advertisedAndRuntime(askUserQuestionToolEntry, {
    questions: [{ question: "What label?", header: "Label", multiSelect: false, freeText: true, options: [] }],
  });
  // The permission component's answered input is re-validated against the advertised schema.
  advertisedAndRuntime(askUserQuestionToolEntry, {
    questions: [{ question: "Which database?", header: "Database", multiSelect: false, options: [{ label: "SQLite", description: "Local file" }, { label: "Postgres", description: "Server" }] }],
    answers: { "Which database?": "SQLite" },
    annotations: { "Which database?": { notes: "on disk" } },
  });
  advertisedAndRuntime(inspectImageToolEntry, { file_path: "/tmp/a.png", operations: "crop 1 2 30 40; zoom 2" });
  advertisedAndRuntime(inspectImageToolEntry, { file_path: "/tmp/a.png", operations: [{ op: "crop", x: 1, y: 2, width: 30, height: 40 }, { op: "rotate", quarter_turns: 1 }], expected_source_sha256: "a".repeat(64) });
  advertisedAndRuntime(notebookEditToolEntry, { notebook_path: "/tmp/a.ipynb", cell_index: 0, new_source: "x = 1", cell_type: "code", edit_mode: "replace", clear_outputs: true });
  advertisedAndRuntime(todoWriteToolEntry, { todos: [{ content: "Step", status: "in_progress", priority: "high", id: "s1", summary: "did", verification: "ran", note: "n" }] });
});

const CARDS: Record<string, Record<string, unknown>> = {
  career: {
    id: "match", type: "career", title: "Match",
    listing: { id: "l1", title: "Backend", checkedOn: "2026-10-13", criteria: [{ id: "c1", text: "Python", kind: "required" }] },
    sources: [{ id: "s1", label: "CV", path: "career/cv.md" }],
    evidence: [{ id: "e1", criterion: "c1", source: "s1", quote: "Built things", uncertainty: "unclear" }],
  },
  whatif: {
    id: "grow", type: "whatif", title: "Savings",
    inputs: [{ id: "r", kind: "range", label: "Rate", value: 5, min: 0, max: 10 }],
    steps: 10, x: { label: "Year" }, series: [{ label: "B", expression: "r" }],
    outputs: [{ label: "Final", expression: "r", prefix: "$", precision: 0 }],
  },
  places: {
    id: "trip", type: "places", title: "Trip",
    groups: [{ id: "food", label: "Food" }],
    places: [{ id: "a", name: "A", lat: 1, lon: 2, group: "food", details: [{ label: "Open", value: "9-5" }], source: { label: "Guide", checkedOn: "2026-10-01" } }],
    itinerary: ["a"],
  },
  diagram: {
    id: "pump", type: "diagram", title: "Pump",
    parts: [{ id: "body", label: "Body", description: "d", shape: { kind: "rect", x: 10, y: 10, width: 50, height: 50 }, offset: { x: 4, y: 0 } }],
    stages: [{ id: "s1", label: "One", text: "t", parts: ["body"] }],
  },
  scene: {
    id: "room", type: "scene", title: "Room",
    regions: [{ id: "wall", label: "Wall", shape: { kind: "polygon", points: [[8, 8], [100, 8], [50, 60]] }, color: "#FFFFFF", fixed: false }],
    swatches: [{ id: "a", label: "A", color: "#000000" }, { id: "b", label: "B", color: "#111111" }],
  },
  board: {
    id: "chairs", type: "board", title: "Chairs", layout: "gallery",
    filters: [{ id: "style", label: "Style", options: [{ label: "Modern" }] }],
    items: [{ id: "c1", title: "C", caption: "c", image: { src: "images/c.png", alt: "a chair" }, credit: "project", tags: { style: "Modern" } }],
  },
  form: {
    id: "party", type: "form", title: "Party",
    fields: [{ id: "guests", kind: "range", label: "Guests", value: 4, min: 1, max: 12 }],
    outputs: [{ label: "Menu", template: "{guests} guests" }],
    followUp: { label: "Suggest", prompt: "Suggest a menu for {guests} guests" },
  },
  tool: {
    id: "pack", type: "tool", title: "Packing list",
    state: [{ name: "items", value: [{ text: "Passport", done: false }] }, { name: "draft", value: "" }],
    root: {
      kind: "stack",
      children: [
        { kind: "row", children: [
          { kind: "input", label: "Item", bind: "draft" },
          { kind: "button", label: "Add", actions: [{ set: "items", to: ["append", "$items", ["record", "text", "$draft", "done", false]] }, { set: "draft", to: "" }] },
        ] },
        { kind: "list", bind: "items", text: "$item.text", check: "done", removable: true },
        { kind: "timer", label: "Leave in", mode: "countdown", seconds: 900 },
      ],
    },
  },
};

test("an AnswerCard call in the flattened shape validates and is shown for every offered type", async () => {
  for (const [type, card] of Object.entries(CARDS)) {
    const input = { card };
    const advertised = validateJsonSchemaValue(input, answerCardToolEntry.inputSchema);
    assert.equal(advertised.valid, true, `${type}: ${advertised.errors.join("; ")}`);
    const shown = await answerCardToolEntry.handler(input, { workspaceRoot: undefined } as never) as { status: string; type: string };
    assert.deepEqual({ status: shown.status, type: shown.type }, { status: "shown", type }, type);
  }
  const patched = await answerCardToolEntry.handler(
    { patch: { card: "party", ops: [{ op: "replace", path: "fields.0.label", value: "Guests!" }] } },
    { workspaceRoot: undefined } as never,
  ) as { status: string; type: string };
  assert.deepEqual({ status: patched.status, type: patched.type }, { status: "shown", type: "patch" });
});
