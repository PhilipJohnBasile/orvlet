// AnswerCard tool rows (specs/intelligent-answers.md, "Constrained card generation").
// Run with: cd packages/ui && pnpm exec tsx --test test/answerCardToolRow.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { AssistantTextRow, ConversationRow, ToolCallRow, TurnHeaderRow } from "@orvlet/shared/orvlet-protocol-v4";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";
import { AnswerCardToolRow, isAnswerCardRow } from "../src/v4/AnswerCardToolRow.js";
import type { ConversationRowRenderContext } from "../src/v4/conversationRowContext.js";
import { buildConversationTurnWorkSegments } from "../src/v4/conversationTurnWorkSegments.js";

const card = JSON.parse(readFileSync(new URL("../../../tests/fixtures/career-card.jsonl", import.meta.url), "utf8").trim()) as Record<string, unknown>;
const base = { turnId: "t1", createdAt: 1, revision: 1 };
const header = { ...base, rowId: 1, kind: "turnHeader", origin: "userInput", state: "completedSuccess", startedAt: 1 } as TurnHeaderRow;
const toolRow = (status: ToolCallRow["status"], input: unknown = { card }): ToolCallRow =>
  ({ ...base, rowId: 2, kind: "toolCall", toolCallId: "call-1", toolName: "AnswerCard", status, inputText: JSON.stringify(input), input }) as ToolCallRow;
const prose = { ...base, rowId: 3, kind: "assistantText", assistantResponseId: "r1", text: "The listing asks for four things.", state: "complete" } as AssistantTextRow;
const context = { sessionId: "task", workspacePath: "/p", theme: "light" } as unknown as ConversationRowRenderContext;

test("a shown card is drawn by the card view; a refused, cancelled or card-less call keeps the tool row", () => {
  assert.equal(isAnswerCardRow(toolRow("success"), context), true);
  assert.equal(isAnswerCardRow(toolRow("running"), context), true);
  assert.equal(isAnswerCardRow(toolRow("inputStreaming", undefined), context), true);
  assert.equal(isAnswerCardRow(toolRow("error"), context), false);
  assert.equal(isAnswerCardRow(toolRow("cancelled"), context), false);
  assert.equal(isAnswerCardRow(toolRow("success", { card: { ...card, type: "table" } }), context), false);
  assert.equal(isAnswerCardRow(toolRow("success"), { sessionId: null }), false, "no assistant scope");
  assert.equal(isAnswerCardRow({ ...toolRow("success"), toolName: "Read" }, context), false);
});

test("a completed turn keeps the card outside the collapsed work history, before the prose", () => {
  const rows: ConversationRow[] = [header, toolRow("success"), prose];
  const [segment] = buildConversationTurnWorkSegments({
    key: "t1",
    header,
    orderedRows: rows,
    assistantTailRows: [],
    latestAssistantTextRow: prose,
    isRunning: false,
    isLastTurn: true,
    isInterrupted: false,
    forceOpenHistory: false,
    timelineOnly: false,
  });
  assert.ok(segment);
  assert.equal(segment.assistantHistoryRows.some((row) => row.rowId === 2), false);
  const kinds = segment.flowItems.map((item) => item.kind);
  const work = segment.flowItems.findIndex((item) => item.kind === "assistantWork" && item.rows.some((row) => row.rowId === 2));
  assert.ok(work >= 0, kinds.join(","));
  assert.ok(work < kinds.indexOf("assistantText"), "the card comes before the prose");
  // A refused call stays inside the work history like any other tool call.
  const [refused] = buildConversationTurnWorkSegments({
    key: "t1", header, orderedRows: [header, toolRow("error"), prose], assistantTailRows: [], latestAssistantTextRow: prose,
    isRunning: false, isLastTurn: true, isInterrupted: false, forceOpenHistory: false, timelineOnly: false,
  });
  assert.ok(refused!.assistantHistoryRows.some((row) => row.rowId === 2));
});

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

test("the tool input renders as the native card with its review hand-over", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const settingService = { get: async () => ({ experimentalWorkspaceTools: true }) };
  const careerService = { connectorAvailability: async () => ({ jobsPlatforms: [], deliveryRoutes: [], note: "" }) };
  const render = (row: ToolCallRow) =>
    act(async () =>
      root.render(
        <ServiceProvider services={{ careerService, settingService } as unknown as IServiceAccessor}>
          <InteractiveAnswerStateProvider scopeKey="owner">
            <AnswerCardToolRow row={row} context={context} />
          </InteractiveAnswerStateProvider>
        </ServiceProvider>,
      ),
    );
  await render(toolRow("inputStreaming", undefined));
  await settle();
  assert.equal(container.querySelector('[data-answer-component="career"]'), null, "nothing renders before the input is complete");
  assert.equal(container.querySelector('[data-testid="interactive-answer"]')!.getAttribute("aria-busy"), "true");
  await render(toolRow("success"));
  await settle();
  assert.ok(container.querySelector('[data-answer-component="career"]'));
  assert.equal(container.querySelectorAll("[data-career-criterion]").length, 4);
  assert.ok([...container.querySelectorAll("button")].some((button) => button.textContent === "Review in a career workspace"));
  await act(async () => root.unmount());
});
