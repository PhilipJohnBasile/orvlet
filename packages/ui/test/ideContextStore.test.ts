// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/ideContextStore.test.ts
// specs/ide-companion.md: the window's single owner of IDE context (stale sequences ignored, clears
// per source, remove and reappear, include and consume), the items a sent message carries, the
// chip's label, and project matching (a remote project is never matched by path).
import assert from "node:assert/strict";
import test from "node:test";
import {
  describeIdeContextForSheet,
  formatIdeContextLocation,
  ideContextPromptItems,
  ideContextSchema,
  type IdeContext,
} from "@orvlet/shared";
import type { AgentManagerProjectInput } from "../src/agent-manager/agentManagerModel.js";
import { parsePromptConversationSelections } from "../src/lib/conversationSelectionReference.js";
import {
  applyIdeContextClear,
  applyIdeContextPublish,
  consumeIdeContext,
  getIdeContext,
  removeIdeContext,
  resetIdeContexts,
  setIdeContextIncluded,
} from "../src/mcp-bridge/ideContextStore.js";
import { findIdeContextProject, mcpBridgeTextWithIdeContext } from "../src/mcp-bridge/mcpBridgeProjection.js";

const FOLDER = "/Users/me/project";
const A = "source_aaaaaaaa";
const B = "source_bbbbbbbb";

function context(line: number, overrides: Partial<IdeContext> = {}): IdeContext {
  return {
    app: "Visual Studio Code",
    activeFile: "src/app.ts",
    selection: { path: "src/app.ts", startLine: line, endLine: line + 2, text: `line ${line}` },
    openFiles: ["src/app.ts", "README.md"],
    ...overrides,
  };
}

test("stale publishes are ignored per source; the newest context is shown", () => {
  resetIdeContexts();
  assert.equal(applyIdeContextPublish({ workspace: FOLDER, source: A, sequence: 2, context: context(10) }), true);
  assert.equal(applyIdeContextPublish({ workspace: FOLDER, source: A, sequence: 1, context: context(1) }), false);
  assert.equal(applyIdeContextPublish({ workspace: FOLDER, source: A, sequence: 2, context: context(2) }), false);
  assert.equal(getIdeContext(FOLDER)?.context.selection?.startLine, 10);
  // Another VS Code window has its own sequence.
  assert.equal(applyIdeContextPublish({ workspace: FOLDER, source: B, sequence: 1, context: context(30) }), true);
  assert.equal(getIdeContext(FOLDER)?.source, B);
  assert.equal(getIdeContext("/Users/me/other"), null);
});

test("a clear removes only its own source's context and must be newer", () => {
  resetIdeContexts();
  applyIdeContextPublish({ workspace: FOLDER, source: A, sequence: 5, context: context(1) });
  assert.equal(applyIdeContextClear({ workspace: FOLDER, source: B, sequence: 9 }), false, "another source");
  assert.ok(getIdeContext(FOLDER));
  assert.equal(applyIdeContextClear({ workspace: FOLDER, source: A, sequence: 4 }), false, "stale clear");
  assert.ok(getIdeContext(FOLDER));
  assert.equal(applyIdeContextClear({ workspace: FOLDER, source: A, sequence: 6 }), true);
  assert.equal(getIdeContext(FOLDER), null);
  // A publish that was overtaken by the clear stays out.
  assert.equal(applyIdeContextPublish({ workspace: FOLDER, source: A, sequence: 6, context: context(2) }), false);
  assert.equal(getIdeContext(FOLDER), null);
});

test("not included by default; include persists across newer selections; remove until a newer publish", () => {
  resetIdeContexts();
  applyIdeContextPublish({ workspace: FOLDER, source: A, sequence: 1, context: context(1) });
  assert.equal(getIdeContext(FOLDER)?.included, false);
  setIdeContextIncluded(FOLDER, true);
  applyIdeContextPublish({ workspace: FOLDER, source: A, sequence: 2, context: context(5) });
  assert.equal(getIdeContext(FOLDER)?.included, true);
  removeIdeContext(FOLDER);
  assert.equal(getIdeContext(FOLDER), null);
  applyIdeContextPublish({ workspace: FOLDER, source: A, sequence: 3, context: context(7) });
  assert.equal(getIdeContext(FOLDER)?.included, false, "a removed context comes back not included");
});

test("consume: the sent context goes away; a newer one stays but is no longer included", () => {
  resetIdeContexts();
  applyIdeContextPublish({ workspace: FOLDER, source: A, sequence: 1, context: context(1) });
  setIdeContextIncluded(FOLDER, true);
  consumeIdeContext(FOLDER, 1);
  assert.equal(getIdeContext(FOLDER), null);

  applyIdeContextPublish({ workspace: FOLDER, source: A, sequence: 2, context: context(2) });
  setIdeContextIncluded(FOLDER, true);
  applyIdeContextPublish({ workspace: FOLDER, source: A, sequence: 3, context: context(3) });
  consumeIdeContext(FOLDER, 2);
  assert.equal(getIdeContext(FOLDER)?.sequence, 3);
  assert.equal(getIdeContext(FOLDER)?.included, false);
});

test("reset forgets everything (the bridge stopped)", () => {
  applyIdeContextPublish({ workspace: FOLDER, source: "source_cccccccc", sequence: 1, context: context(1) });
  resetIdeContexts();
  assert.equal(getIdeContext(FOLDER), null);
});

test("label, sheet sentence and the selection-block items of a sent message", () => {
  assert.equal(formatIdeContextLocation(context(12)), "src/app.ts:12–14");
  assert.equal(formatIdeContextLocation(context(1, { selection: { path: "src/app.ts", startLine: 4, endLine: 4, text: "x" } })), "src/app.ts:4");
  assert.equal(formatIdeContextLocation(context(1, { selection: undefined })), "src/app.ts");
  assert.equal(
    describeIdeContextForSheet(context(12)),
    "It includes the selection from src/app.ts, lines 12–14 (3 lines), and the names of 1 open file from VS Code.",
  );
  assert.deepEqual(ideContextPromptItems(context(12)), [
    { path: "src/app.ts:12-14", text: "line 12" },
    { text: "Other files open in VS Code:\n- README.md" },
  ]);
  assert.deepEqual(ideContextPromptItems(context(1, { selection: undefined, openFiles: [] })), [
    { path: "src/app.ts", text: "The file open in VS Code (no selection)." },
  ]);
  const truncated = ideContextPromptItems(
    context(1, { selection: { path: "src/app.ts", startLine: 1, endLine: 400, text: "abc", truncated: true } }),
  );
  assert.equal(truncated[0]?.text, "abc\n[truncated]");

  // The sent text is the composer's selection block, so the message bubble shows it as selections.
  const text = mcpBridgeTextWithIdeContext("Explain this", context(12));
  const parsed = parsePromptConversationSelections(text);
  assert.equal(parsed.visibleContent, "Explain this");
  assert.deepEqual(parsed.references, [
    { path: "src/app.ts:12-14", text: "line 12" },
    { text: "Other files open in VS Code:\n- README.md" },
  ]);
  assert.equal(mcpBridgeTextWithIdeContext("Plain", undefined), "Plain");
});

test("IDE context matches a local project by exact key; a remote project never matches by path", () => {
  const projects = [
    { label: "remote", workspacePath: FOLDER, endpointKey: "ssh:box", isNoProject: false },
    { label: "identity", workspacePath: "/Users/me/ident", workspaceIdentity: "remote:ssh:box:/Users/me/ident", isNoProject: false },
    { label: "local", workspacePath: "/Users/me/local", isNoProject: false },
  ] as unknown as AgentManagerProjectInput[];
  assert.equal(findIdeContextProject(projects, FOLDER), undefined, "a remote project with the same path");
  assert.equal(findIdeContextProject(projects, "/Users/me/ident"), undefined, "a path never matches an identity");
  assert.equal(findIdeContextProject(projects, "/Users/me/local")?.label, "local");
  assert.equal(findIdeContextProject(projects, "/Users/me/local/"), undefined, "exact key only");
});


test("active-file diagnostics stay bounded and appear only in the included context projection", () => {
  const diagnostics = [
    {
      severity: "error" as const,
      startLine: 8,
      startColumn: 3,
      endLine: 8,
      endColumn: 9,
      source: "ts",
      code: "2322",
      message: "Type 'string' is not assignable to type 'number'.",
    },
  ];
  const value = context(8, { diagnostics, diagnosticsOmitted: 2 });
  assert.equal(ideContextSchema.safeParse(value).success, true);
  assert.equal(
    describeIdeContextForSheet(value),
    "It includes the selection from src/app.ts, lines 8–10 (3 lines), 1 editor diagnostic (2 omitted), and the names of 1 open file from VS Code.",
  );
  assert.deepEqual(ideContextPromptItems(value), [
    { path: "src/app.ts:8-10", text: "line 8" },
    {
      text: "Diagnostics from VS Code:\n- src/app.ts:8:3: error (ts 2322): Type 'string' is not assignable to type 'number'.\n- 2 more diagnostics omitted by the editor limit.",
    },
    { text: "Other files open in VS Code:\n- README.md" },
  ]);
  assert.equal(ideContextSchema.safeParse({ ...value, activeFile: undefined }).success, false);
  assert.equal(
    ideContextSchema.safeParse({ ...value, diagnostics: Array.from({ length: 21 }, () => diagnostics[0]) }).success,
    false,
  );
  assert.equal(
    ideContextSchema.safeParse({
      ...value,
      diagnostics: [{ ...diagnostics[0], endLine: 7, endColumn: 2 }],
    }).success,
    false,
  );
});
