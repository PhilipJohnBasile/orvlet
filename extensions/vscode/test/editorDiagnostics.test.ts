import assert from "node:assert/strict";
import test from "node:test";
import {
  EDITOR_DIAGNOSTIC_MAX_COUNT,
  EDITOR_DIAGNOSTIC_MAX_TOTAL_CHARS,
  snapshotEditorDiagnostics,
  type EditorDiagnosticInput,
} from "../src/editorDiagnostics.js";

function diagnostic(overrides: Partial<EditorDiagnosticInput> = {}): EditorDiagnosticInput {
  return {
    severity: 0,
    message: "Unexpected token",
    start: { line: 2, character: 4 },
    end: { line: 2, character: 8 },
    source: "TypeScript",
    code: 1005,
    ...overrides,
  };
}

test("editor diagnostics use 1-based ranges and retain bounded metadata", () => {
  const result = snapshotEditorDiagnostics([diagnostic()]);
  assert.deepEqual(result, {
    diagnostics: [
      {
        severity: "error",
        startLine: 3,
        startColumn: 5,
        endLine: 3,
        endColumn: 9,
        message: "Unexpected token",
        source: "TypeScript",
        code: "1005",
      },
    ],
    omitted: 0,
  });
});

test("diagnostic count and total message characters are bounded with omission evidence", () => {
  const tooMany = snapshotEditorDiagnostics(
    Array.from({ length: EDITOR_DIAGNOSTIC_MAX_COUNT + 2 }, (_, index) => diagnostic({ message: `issue ${index}` })),
  );
  assert.equal(tooMany.diagnostics.length, EDITOR_DIAGNOSTIC_MAX_COUNT);
  assert.equal(tooMany.omitted, 2);

  const overBudget = snapshotEditorDiagnostics(Array.from({ length: 12 }, () => diagnostic({ message: "x".repeat(750) })));
  assert.equal(overBudget.diagnostics.reduce((total, item) => total + item.message.length, 0), EDITOR_DIAGNOSTIC_MAX_TOTAL_CHARS);
  assert.ok(overBudget.omitted > 0);
});

test("empty diagnostics are ignored and control characters are removed", () => {
  const result = snapshotEditorDiagnostics([
    diagnostic({ message: "   " }),
    diagnostic({ message: "unsafe\u0000 message", source: "lint\nplugin", code: { value: "E1" } }),
  ]);
  assert.equal(result.diagnostics.length, 1);
  assert.equal(result.diagnostics[0]?.message, "unsafe  message");
  assert.equal(result.diagnostics[0]?.source, "lint plugin");
  assert.equal(result.diagnostics[0]?.code, "E1");
});
