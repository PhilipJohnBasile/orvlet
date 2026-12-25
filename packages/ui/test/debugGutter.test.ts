// Run from packages/ui with: pnpm exec tsx --test test/debugGutter.test.ts
// The file editor's breakpoint gutter and paused line (specs/debug-workbench.md, "Interface") with
// real CodeMirror in jsdom, and the Run and Debug pane's pure helpers.
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost", pretendToBeVisual: true });
const globals = [
  "window", "Window", "document", "navigator", "Node", "Text", "HTMLElement", "Element", "MutationObserver", "getSelection",
  "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle", "KeyboardEvent", "MouseEvent", "Event", "Range", "DOMRect",
];
for (const name of globals) {
  const value = (dom.window as unknown as Record<string, unknown>)[name];
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value: typeof value === "function" && /^[a-z]/u.test(name) ? (value as (...args: unknown[]) => unknown).bind(dom.window) : value,
  });
}
const rangePrototype = dom.window.Range.prototype as unknown as Record<string, unknown>;
rangePrototype.getClientRects = () => [];
rangePrototype.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });

const { EditorState } = await import("@codemirror/state");
const { EditorView } = await import("@codemirror/view");
const { baseDocumentField } = await import("../src/file-editor/codemirror/baseDocument.js");
const { baseLineAt, debugBreakpointLines, debugGutter, setDebugMarks } = await import("../src/file-editor/codemirror/debugGutter.js");
const { relativeToWorkspace, splitArguments, testTreeRows, formatDuration } = await import("../src/run-debug/runDebugFormat.js");
const { selectFileDebugMarks } = await import("../src/run-debug/useRunDebug.js");

const DOC = ["function total(items) {", "  let sum = 0;", "  for (const item of items) sum += item;", "  return sum;", "}"].join("\n");

function editor(onToggle: (line: number) => void = () => undefined, onUnsavedLine: () => void = () => undefined) {
  return new EditorView({
    parent: document.getElementById("root")!,
    state: EditorState.create({ doc: DOC, extensions: [baseDocumentField, debugGutter({ onToggle, onUnsavedLine })] }),
  });
}

test("markers show bound, pending and unbound breakpoints and the paused line", () => {
  const view = editor();
  view.dispatch({
    effects: setDebugMarks.of({
      breakpoints: [
        { line: 2, verified: true },
        { line: 3, condition: "item > 3" },
        { line: 4, verified: false, message: "No code on this line" },
      ],
      executionLine: 3,
    }),
  });
  const markers = [...view.dom.querySelectorAll(".cm-breakpoint-gutter .cm-debug-marker[data-breakpoint], .cm-breakpoint-gutter .cm-debug-marker[data-execution]")] as HTMLElement[];
  const kinds = markers.map((marker) => `${marker.dataset.breakpoint ?? "-"}/${marker.dataset.execution ?? "-"}`);
  assert.deepEqual(kinds, ["bound/-", "pending/true", "unbound/-"]);
  assert.match(markers[1]!.title, /Paused here · Breakpoint when item > 3/u);
  assert.match(markers[2]!.title, /No code on this line/u);
  const paused = view.dom.querySelectorAll(".cm-debug-execution-line");
  assert.equal(paused.length, 1);
  assert.match(paused[0]!.textContent ?? "", /for \(const item/u);
  assert.deepEqual(debugBreakpointLines(view.state), [2, 3, 4]);
  view.destroy();
});

test("marks follow unsaved edits and map back to the line on disk; typed lines have none", () => {
  const view = editor();
  view.dispatch({ effects: setDebugMarks.of({ breakpoints: [{ line: 4, verified: true }], executionLine: 4 }) });
  // Insert two lines at the top: the breakpoint and the paused line move down with their line.
  view.dispatch({ changes: { from: 0, insert: "// one\n// two\n" } });
  assert.equal(view.state.doc.line(6).text, "  return sum;");
  assert.deepEqual(debugBreakpointLines(view.state), [4], "still line 4 on disk");
  assert.equal(baseLineAt(view.state, view.state.doc.line(6).from), 4);
  assert.equal(baseLineAt(view.state, view.state.doc.line(1).from), null, "a typed line has no line on disk");
  assert.equal(view.dom.querySelector(".cm-debug-execution-line")?.textContent, "  return sum;");
  // New marks from the Host replace the old ones.
  view.dispatch({ effects: setDebugMarks.of({ breakpoints: [], executionLine: null }) });
  assert.deepEqual(debugBreakpointLines(view.state), []);
  assert.equal(view.dom.querySelectorAll(".cm-debug-execution-line").length, 0);
  view.destroy();
});

test("pane helpers: relative paths, argument splitting, durations", () => {
  assert.equal(relativeToWorkspace("/w/src/a.ts", "/w"), "src/a.ts");
  assert.equal(relativeToWorkspace("/other/a.ts", "/w/"), "/other/a.ts");
  assert.deepEqual(splitArguments(`--port 3000 "two words" 'x y' z`), ["--port", "3000", "two words", "x y", "z"]);
  assert.deepEqual(splitArguments(`  `), []);
  assert.deepEqual(splitArguments(`""`), [""]);
  assert.equal(formatDuration(0.2), "<1 ms");
  assert.equal(formatDuration(12.4), "12 ms");
  assert.equal(formatDuration(1500), "1.50 s");
});

test("test tree rows nest by parent, collapse and filter", () => {
  const item = (id: string, namePath: string[], line: number, parentId?: string) => ({
    id,
    kind: (namePath.length === 1 && id.startsWith("s") ? "suite" : "test") as "suite" | "test",
    label: namePath[namePath.length - 1]!,
    namePath,
    path: "/w/a.test.ts",
    line,
    ...(parentId ? { parentId } : {}),
    status: "idle" as const,
  });
  const items = [item("s1", ["math"], 1), item("t1", ["math", "adds"], 2, "s1"), item("t2", ["math", "fails"], 3, "s1"), item("t3", ["top"], 9)];
  assert.deepEqual(
    testTreeRows(items, new Set(), "").map((row) => [row.item.id, row.depth, row.hasChildren]),
    [
      ["s1", 0, true],
      ["t1", 1, false],
      ["t2", 1, false],
      ["t3", 0, false],
    ],
  );
  assert.deepEqual(
    testTreeRows(items, new Set(["s1"]), "").map((row) => row.item.id),
    ["s1", "t3"],
  );
  assert.deepEqual(
    testTreeRows(items, new Set(["s1"]), "fail").map((row) => row.item.id),
    ["s1", "t2"],
    "a filter shows matches inside collapsed suites",
  );
});

test("the editor's view of a file: its breakpoints and the paused top frame", () => {
  const snapshot = {
    workspaceKey: "/w",
    breakpoints: [
      { path: "/w/a.ts", line: 3, verified: true },
      { path: "/w/b.ts", line: 1 },
    ],
    session: {
      id: "s",
      adapter: "node" as const,
      kind: "launch" as const,
      owner: "user" as const,
      label: "a.ts",
      state: "stopped" as const,
      threads: [],
      frames: [
        { id: 0, name: "f", path: "/w/a.ts", line: 3, column: 1 },
        { id: 1, name: "g", path: "/w/b.ts", line: 8, column: 1 },
      ],
      output: "",
      outputDropped: false,
      startedAt: 0,
    },
  };
  assert.deepEqual(selectFileDebugMarks(snapshot, "/w/a.ts"), { breakpoints: [{ line: 3, verified: true }], executionLine: 3 });
  assert.deepEqual(selectFileDebugMarks(snapshot, "/w/b.ts"), { breakpoints: [{ line: 1 }], executionLine: null }, "only the top frame is the paused line");
  assert.deepEqual(selectFileDebugMarks(null, "/w/a.ts"), { breakpoints: [], executionLine: null });
});

test("shadow check failures become one message for the agent with the end of each output", async () => {
  const { formatShadowFailures } = await import("../src/run-debug/ShadowChecks.js");
  const output = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`).join("\n");
  const text = formatShadowFailures({
    id: "r",
    state: "failed",
    trigger: "manual",
    startedAt: 0,
    head: "0123456789abcdef",
    checks: [
      { taskId: "npm:lint", label: "pnpm run lint", state: "passed", output: "fine" },
      { taskId: "npm:typecheck", label: "pnpm run typecheck", state: "failed", exitCode: 2, output },
    ],
  });
  assert.match(text, /on 01234567/u);
  assert.match(text, /`pnpm run typecheck` failed \(exit code 2\)/u);
  assert.doesNotMatch(text, /pnpm run lint/u, "passed checks are not sent");
  assert.doesNotMatch(text, /line 20\n/u);
  assert.match(text, /line 21\n[\s\S]*line 60/u, "the last 40 lines");
});
