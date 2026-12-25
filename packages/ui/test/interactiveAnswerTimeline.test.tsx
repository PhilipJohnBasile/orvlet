// Run with node --experimental-test-module-mocks --import tsx --test test/interactiveAnswerTimeline.test.tsx.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { registerHooks } from "node:module";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { MessageResponse } from "../src/components/ai-elements/message.js";
import { HtmlWidgetScopeContext } from "../src/visualization/HtmlWidgetBlock.js";
import { splitConversationTimelineLiveTail } from "../src/v4/conversationTimelineLiveTail.js";
import { buildConversationTurnRenderUnits, type ConversationTurnRenderUnit } from "../src/v4/conversationTurnRenderUnits.js";

registerHooks({ load(url, context, nextLoad) {
  if (/\.(png|jpe?g|gif|webp|svg|mp3|wav|css)(\?.*)?$/u.test(url)) {
    return { format: "module", shortCircuit: true, source: `export default ${JSON.stringify(url)};` };
  }
  return nextLoad(url, context);
} });

// Keep the actual timeline owner, partition, TurnGroup, Markdown renderer and native controls. Exclude task
// services/action bars and unrelated recording/navigation surfaces from this presentation check.
for (const [path, exported] of [
  ["../src/v4/ChapterRail.tsx", "ChapterRail"],
  ["../src/v4/ConversationTurnNavigator.tsx", "ConversationTurnNavigator"],
  ["../src/v4/ConversationPendingGuideList.tsx", "ConversationPendingGuideList"],
  ["../src/v4/ConversationSelectionTooltip.tsx", "ConversationSelectionTooltip"],
  ["../src/v4/ConversationToolOutputRecording.tsx", "ConversationToolOutputRecording"],
  ["../src/walkthrough/TaskWalkthroughCard.tsx", "TaskWalkthroughCard"],
  ["../src/citation-check/CitationCheckCard.tsx", "CitationCheckCard"],
  ["../src/v4/TurnBrief.tsx", "TurnBrief"],
  ["../src/v4/ConversationTurnSources.tsx", "ConversationTurnSources"],
  ["../src/v4/ConversationTurnPastTasks.tsx", "ConversationTurnPastTasks"],
] as const) mock.module(new URL(path, import.meta.url), { namedExports: { [exported]: () => null } });
mock.module(new URL("../src/v4/ConversationTurnRow.tsx", import.meta.url), { namedExports: {
  resolveAssistantCopyText: (unit: ConversationTurnRenderUnit) => unit.assistantTextRows.map((row) => row.text).join("\n"),
  ConversationTurnRow: ({ row }: { row: ConversationRow }) => row.kind === "assistantText" ? (
    <HtmlWidgetScopeContext.Provider value={{ workspaceKey: "remote-a:/project", taskId: "task", responseKey: "answer" }}>
      <MessageResponse streaming={row.state === "streaming"}>{row.text}</MessageResponse>
    </HtmlWidgetScopeContext.Provider>
  ) : null,
} });
const { ConversationTimeline } = await import("../src/v4/ConversationTimeline.js");

const card = JSON.stringify({
  id: "pump", type: "diagram", title: "Pump", parts: [
    { id: "body", label: "Body", description: "Fluid chamber.", shape: { kind: "rect", x: 200, y: 100, width: 160, height: 160 }, offset: { x: 100, y: 0 } },
  ],
});
const markdown = `Inspect this schematic.\n\n\`\`\`orvlet-ui\n${card}\n`;
function rows(state: "running" | "completedSuccess" | "completedInterrupted" | "failed", text = markdown, turnId = "t1"): ConversationRow[] {
  const base = { turnId, createdAt: 1, revision: 1 };
  return [
    { ...base, rowId: 1, kind: "turnHeader", origin: "userInput", state, startedAt: 1 },
    { ...base, rowId: 2, kind: "assistantText", assistantResponseId: "answer", text, state: state === "running" ? "streaming" : "complete" },
  ] as ConversationRow[];
}

test("only the last interactive turn stays in the normal-flow tail after success, interruption or failure", () => {
  for (const state of ["running", "completedSuccess", "completedInterrupted", "failed"] as const) {
    const units = buildConversationTurnRenderUnits(rows(state));
    const split = splitConversationTimelineLiveTail(units);
    assert.ok(split.liveUnit === units[0], state);
    assert.equal(split.liveUnitIndex, 0);
    assert.equal(split.virtualizedUnits.length, 0);
  }
  const plain = buildConversationTurnRenderUnits(rows("completedSuccess", "Plain answer."));
  assert.equal(splitConversationTimelineLiveTail(plain).liveUnit, null);
  const interactive = buildConversationTurnRenderUnits(rows("completedSuccess"));
  const next = buildConversationTurnRenderUnits(rows("running", "Next response.", "t2"));
  const split = splitConversationTimelineLiveTail([...interactive, ...next]);
  assert.equal(split.virtualizedUnits.length, 1);
  assert.ok(split.virtualizedUnits[0] === interactive[0]);
  assert.ok(split.liveUnit === next[0]);
  assert.equal(splitConversationTimelineLiveTail([...interactive, ...plain]).liveUnit, null);
  assert.equal(splitConversationTimelineLiveTail([]).liveUnit, null);
  for (const text of ["Plain orvlet-ui text", "```json\n{}\n```", "<orvlet-ui>"]) {
    assert.equal(splitConversationTimelineLiveTail(buildConversationTurnRenderUnits(rows("completedSuccess", text))).liveUnit, null);
  }
});

test("native text keeps its direct work-segment slot without gaining final-action authority", () => {
  const active = buildConversationTurnRenderUnits(rows("running"))[0]!;
  const complete = buildConversationTurnRenderUnits(rows("completedSuccess"))[0]!;
  assert.equal(active.workSegments?.[0]?.flowItems.at(-1)?.kind, "assistantText");
  assert.equal(complete.workSegments?.[0]?.flowItems.at(-1)?.kind, "assistantText");
  assert.equal(active.latestAssistantTextRow, undefined);
  assert.equal(complete.latestAssistantTextRow?.rowId, 2);
  const plain = buildConversationTurnRenderUnits(rows("running", "Still writing plain text."))[0]!;
  assert.equal(plain.workSegments?.[0]?.flowItems.at(-1)?.kind, "assistantHistory");
});

test("actual timeline and Markdown keep the same focused diagram input when the running turn completes", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const context = { workspacePath: "/project", workspaceIdentity: "remote-a:/project", sessionId: "task", theme: "light", codePreviewSettings: {} } as never;
  const render = async (state: "running" | "completedSuccess") => {
    const records = rows(state, state === "running" ? markdown : `${markdown}\`\`\`\n\nThe answer is complete.`);
    await act(async () => root.render(<OrvletIntlProvider><TooltipProvider><ConversationTimeline
      rows={records} totalCount={records.length} sessionKey="task" rowContext={context}
      sessionPhase={state === "running" ? "running" : "completedSuccess"} hideTurnNavigator
    /></TooltipProvider></OrvletIntlProvider>));
  };
  try {
    await render("running");
    const input = container.querySelector<HTMLInputElement>('input[type="range"]');
    assert.ok(input, "The actual Markdown path rendered the native diagram");
    await act(async () => {
      Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(input, "25");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    input.focus();
    assert.ok(testDom.window.document.activeElement === input);
    await render("completedSuccess");
    assert.ok(input.isConnected, "Completion must not detach the active control");
    assert.ok(container.querySelector('input[type="range"]') === input, "Completion must preserve DOM identity");
    assert.ok(testDom.window.document.activeElement === input, "Completion must preserve focus");
    assert.equal(input.value, "25");
  } finally { await act(async () => root.unmount()); }
});
