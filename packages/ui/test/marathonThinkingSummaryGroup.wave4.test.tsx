// Wave 4A-3: Marathon-thinking decluttering (empty streaming reasoning filter,
// ConsecutiveSummaryGroup folding, compact statistics, and SummaryPreviewContext).
// Pure CPU JSDOM + node:test (zero GPU, zero network).
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  AssistantTextRow,
  ConversationRow,
  ReasoningRow,
  SubagentRow,
  ToolCallRow,
  UserInputRow,
} from "@orvlet/shared/orvlet-protocol-v4";
import { TID_CHAT_REASONING_CONTENT, TID_CHAT_REASONING_TRIGGER } from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import {
  buildAssistantWorkRenderItems,
  computeAssistantSummaryStatistics,
  foldConsecutiveSummaryGroups,
  formatAssistantSummaryStatistics,
  getActiveAssistantSummaryItem,
  getAssistantSummaryChangeFiles,
  getAssistantSummaryIconItem,
  getAssistantSummaryTailRowId,
  getAssistantSummaryToolCategory,
  groupConsecutiveAssistantSummaries,
  normalizeSummaryFilePath,
} from "../src/v4/conversationAssistantWorkItems.js";
import {
  ConsecutiveSummaryGroup,
  SummaryGroupBoundaryContext,
  SummaryIconOnlyContext,
  SummaryPreviewContext as ToolSummaryPreviewContext,
  ToolSummaryRow,
} from "../src/ToolCallBlocks/ToolSummaryRow.js";
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
  SummaryPreviewContext,
  resolveReasoningBoldLead,
  useReasoning,
} from "../src/components/ai-elements/reasoning.js";

function reasoningRow(
  rowId: number,
  text: string,
  state: ReasoningRow["state"] = "complete",
): ReasoningRow {
  return {
    kind: "reasoning",
    rowId,
    createdAt: rowId * 1000,
    createdAtSeq: rowId,
    turnId: "turn-1",
    text,
    state,
  } as ReasoningRow;
}

function toolRow(
  rowId: number,
  toolName: string,
  options?: {
    status?: ToolCallRow["status"];
    input?: Record<string, unknown>;
    error?: ToolCallRow["error"];
    reviewerDenial?: ToolCallRow["reviewerDenial"];
    userDenied?: ToolCallRow["userDenied"];
    output?: ToolCallRow["output"];
    toolCallId?: string;
  },
): ToolCallRow {
  const input = options?.input ?? {};
  return {
    kind: "toolCall",
    rowId,
    createdAt: rowId * 1000,
    createdAtSeq: rowId,
    turnId: "turn-1",
    toolCallId: options?.toolCallId ?? `call-${rowId}`,
    toolName,
    status: options?.status ?? "success",
    inputText: JSON.stringify(input),
    input,
    ...(options?.error ? { error: options.error } : {}),
    ...(options?.reviewerDenial ? { reviewerDenial: options.reviewerDenial } : {}),
    ...(options?.userDenied ? { userDenied: options.userDenied } : {}),
    ...(options?.output ? { output: options.output } : {}),
  } as ToolCallRow;
}

function assistantTextRow(rowId: number, text: string): AssistantTextRow {
  return {
    kind: "assistantText",
    rowId,
    createdAt: rowId * 1000,
    createdAtSeq: rowId,
    turnId: "turn-1",
    text,
    state: "complete",
  } as AssistantTextRow;
}

function userInputRow(rowId: number, text: string): UserInputRow {
  return {
    kind: "userInput",
    rowId,
    createdAt: rowId * 1000,
    createdAtSeq: rowId,
    turnId: "turn-1",
    text,
    delivery: "prompt",
  } as UserInputRow;
}

function subagentRow(rowId: number, parentToolCallId: string): SubagentRow {
  return {
    kind: "subagent",
    rowId,
    createdAt: rowId * 1000,
    createdAtSeq: rowId,
    turnId: "turn-1",
    parentToolCallId,
    childSessionId: `child-${rowId}`,
    status: "completed",
  } as unknown as SubagentRow;
}

const SHOW_ALL_REASONING = { messageStreamShowReasoning: true };

test("empty and whitespace-only streaming reasoning shells are filtered out without disturbing settled reasoning or tail boundary", () => {
  const emptyStreaming = reasoningRow(1, "", "streaming");
  const whitespaceStreaming = reasoningRow(2, "   \n\t  ", "streaming");
  const activeStreaming = reasoningRow(3, "  Inspecting callers", "streaming");
  const completedEmpty = reasoningRow(4, "", "complete");
  const readCall = toolRow(5, "Read", { input: { file_path: "src/index.ts" } });
  const trailingEmptyStream = reasoningRow(6, "\n  ", "streaming");

  const items = buildAssistantWorkRenderItems(
    [emptyStreaming, whitespaceStreaming, activeStreaming, completedEmpty, readCall, trailingEmptyStream],
    SHOW_ALL_REASONING,
  );

  assert.deepEqual(
    items.map((item) => (item.kind === "row" ? item.row.rowId : item.rowId)),
    [3, 4, 5],
    "only zero-text/whitespace streaming reasoning rows are suppressed",
  );

  const hiddenItems = buildAssistantWorkRenderItems([activeStreaming], {
    messageStreamShowReasoning: true,
    reasoningDisplay: "hidden",
  });
  assert.equal(hiddenItems.length, 0, "reasoningDisplay=hidden still hides non-empty streaming reasoning");

  const turnRows: ConversationRow[] = [
    userInputRow(0, "Fix bug"),
    readCall,
    trailingEmptyStream,
  ];
  assert.equal(
    getAssistantSummaryTailRowId(turnRows, SHOW_ALL_REASONING),
    5,
    "tailRowId stays on the last visible item while a trailing streaming reasoning row is whitespace-only",
  );

  assert.equal(
    getAssistantSummaryTailRowId([...turnRows, userInputRow(7, "Guided follow-up")], SHOW_ALL_REASONING),
    undefined,
    "trailing userInput closes tail boundary",
  );
});

test("getAssistantSummaryToolCategory classifies explore/run/change/session, caches via WeakMap, and excludes boundaries", () => {
  const readCall = toolRow(1, "Read", { input: { file_path: "a.ts" } });
  const grepCall = toolRow(2, "Grep", { input: { pattern: "foo" } });
  const webFetchCall = toolRow(3, "WebFetch", { input: { url: "https://example.com" } });
  const bashCall = toolRow(4, "Bash", { input: { command: "pnpm test" } });
  const failedExitBash = toolRow(5, "Bash", {
    status: "error",
    input: { command: "pnpm test" },
    error: { code: "exit_code", message: "exit 1" },
  });
  const nodeReplCall = toolRow(6, "js", { input: { code: "1 + 1" } });
  const editCall = toolRow(7, "Edit", { input: { file_path: "a.ts" } });
  const sessionCall = toolRow(8, "ReadSessionContext", { input: { sessionId: "s1" } });
  const searchSessionsCall = toolRow(9, "SearchSessions", { input: { query: "test" } });

  assert.equal(getAssistantSummaryToolCategory(readCall), "explore");
  assert.equal(getAssistantSummaryToolCategory(readCall), "explore"); // WeakMap hit
  assert.equal(getAssistantSummaryToolCategory(grepCall), "explore");
  assert.equal(getAssistantSummaryToolCategory(webFetchCall), "explore");
  assert.equal(getAssistantSummaryToolCategory(bashCall), "run");
  assert.equal(getAssistantSummaryToolCategory(failedExitBash), "run");
  assert.equal(getAssistantSummaryToolCategory(nodeReplCall), "run");
  assert.equal(getAssistantSummaryToolCategory(editCall), "change");
  assert.equal(getAssistantSummaryToolCategory(sessionCall), "session");
  assert.equal(getAssistantSummaryToolCategory(searchSessionsCall), "session");

  // Hard boundaries must return null so they are never swallowed into summary groups.
  const pendingApproval = toolRow(10, "Bash", {
    status: "pendingApproval",
    input: { command: "rm -rf tmp" },
  });
  const deniedByPolicy = toolRow(11, "Bash", {
    status: "error",
    input: { command: "cat secret.txt" },
    error: { code: "denied", message: "Blocked by shell policy" },
  });
  const userDenied = toolRow(12, "Edit", {
    status: "error",
    input: { file_path: "a.ts" },
    userDenied: { retriedAs: "call-99" },
  });
  const workflowList = toolRow(13, "list_workflow_runs", { input: {} });
  const workflowCreate = toolRow(14, "CreateWorkflow", { input: {} });
  const orchCall = toolRow(15, "app_list_tasks", { input: {} });
  const todoCall = toolRow(16, "TodoWrite", { input: { todos: [] } });
  const askCall = toolRow(17, "AskUserQuestion", { input: { questions: [] } });
  const agentCall = toolRow(18, "Agent", { input: { prompt: "Subtask" } });

  for (const excluded of [
    pendingApproval,
    deniedByPolicy,
    userDenied,
    workflowList,
    workflowCreate,
    orchCall,
    todoCall,
    askCall,
    agentCall,
  ]) {
    assert.equal(
      getAssistantSummaryToolCategory(excluded),
      null,
      `expected ${excluded.toolName} (${excluded.status}) to be excluded from summary grouping`,
    );
  }
});

test("30-step marathon-thinking trace folds into one ConsecutiveSummaryGroup while boundaries split cleanly", () => {
  const marathonRows: ConversationRow[] = [];
  let rowId = 1;
  for (let step = 0; step < 10; step += 1) {
    marathonRows.push(reasoningRow(rowId++, `**Step ${step + 1} planning**\nChecking module ${step}`));
    marathonRows.push(toolRow(rowId++, "Read", { input: { file_path: `src/mod-${step}.ts` } }));
    marathonRows.push(
      toolRow(rowId++, "Bash", {
        input: { command: `node --test mod-${step}.test.ts` },
        status: step === 2 ? "error" : "success",
        ...(step === 2 ? { error: { code: "exit_code", message: "Assertion failed" } } : {}),
      }),
    );
  }
  // Interleave an empty streaming reasoning shell that must be filtered before folding.
  marathonRows.push(reasoningRow(rowId++, "   ", "streaming"));

  const items = buildAssistantWorkRenderItems(marathonRows as never, SHOW_ALL_REASONING);
  assert.equal(items.length, 30, "30 non-empty interleaved steps remain after filtering empty stream");

  const groups = groupConsecutiveAssistantSummaries(items);
  assert.equal(groups.length, 1, "all 30 interleaved reasoning + tool rows fold into 1 summary group");
  assert.equal(groups[0]?.isSummaryGroup, true);
  assert.equal(groups[0]?.firstRowId, 1);
  assert.equal(groups[0]?.lastRowId, 30);
  assert.equal(groups[0]?.hasActiveItem, false);

  const folded = foldConsecutiveSummaryGroups(items);
  assert.equal(folded.length, 1);
  assert.equal(folded[0]?.kind, "consecutiveSummaryGroup");
  if (folded[0]?.kind === "consecutiveSummaryGroup") {
    assert.equal(folded[0].items.length, 30);
    assert.equal(folded[0].rowId, 1);
    assert.equal(folded[0].lastRowId, 30);
  }

  const stats = computeAssistantSummaryStatistics(items, "/workspace");
  assert.equal(stats.reasoningCount, 10);
  assert.equal(stats.exploreCount, 10);
  assert.equal(stats.runCount, 10);
  assert.equal(stats.failedCount, 1);
  assert.equal(stats.totalToolSteps, 20);
  assert.equal(
    formatAssistantSummaryStatistics(items, { workspacePath: "/workspace", completed: true }),
    "Thought, explored 10 items, ran 10 commands, 1 failed",
  );

  // Boundaries: assistantText, orchestrationGroup, agentToolCall, and policy-denied call split groups.
  const mixedRows = [
    reasoningRow(101, "Thinking before reads"),
    toolRow(102, "Read", { input: { file_path: "a.ts" } }),
    toolRow(103, "Read", { input: { file_path: "b.ts" } }), // forms exploreGroup with 102
    assistantTextRow(104, "Intermediate answer"),
    toolRow(105, "app_list_tasks"),
    toolRow(106, "app_message_task"), // forms orchestrationGroup
    toolRow(107, "Agent", { toolCallId: "agent-1", input: { prompt: "Inspect" } }),
    subagentRow(108, "agent-1"),
    reasoningRow(109, "Follow-up reasoning"),
    toolRow(110, "Bash", { input: { command: "pnpm lint" }, status: "running" }),
    toolRow(111, "Bash", {
      input: { command: "cat forbidden.txt" },
      status: "error",
      error: { code: "denied", message: "Blocked" },
    }),
    reasoningRow(112, "Standalone final thought"),
  ];

  const mixedItems = buildAssistantWorkRenderItems(mixedRows as never, SHOW_ALL_REASONING);
  const mixedFolded = foldConsecutiveSummaryGroups(mixedItems);

  assert.deepEqual(
    mixedFolded.map((item) => item.kind),
    [
      "consecutiveSummaryGroup", // reasoning(101) + exploreGroup(102, 103)
      "row", // assistantText(104)
      "orchestrationGroup", // app_list_tasks + app_message_task
      "agentToolCall", // Agent(107) + subagent(108)
      "consecutiveSummaryGroup", // reasoning(109) + running Bash(110)
      "row", // denied Bash(111)
      "row", // standalone reasoning(112) stays unfolded
    ],
  );

  const firstGroup = mixedFolded[0];
  assert.equal(firstGroup?.kind, "consecutiveSummaryGroup");
  if (firstGroup?.kind === "consecutiveSummaryGroup") {
    assert.equal(firstGroup.lastRowId, 103, "lastRowId reads tail row of nested exploreGroup");
    assert.equal(
      formatAssistantSummaryStatistics(firstGroup.items, { completed: true }),
      "Thought and explored 2 items",
    );
  }

  const runningGroup = mixedFolded[4];
  assert.equal(runningGroup?.kind, "consecutiveSummaryGroup");
  if (runningGroup?.kind === "consecutiveSummaryGroup") {
    assert.equal(runningGroup.hasActiveItem, true);
    const active = getActiveAssistantSummaryItem(runningGroup.items);
    assert.equal(active?.kind === "row" ? active.row.rowId : -1, 110);
    assert.equal(
      formatAssistantSummaryStatistics(runningGroup.items, { completed: false }),
      "Thinking and running 1 command",
    );
  }
});

test("path deduplication, representative icon priority, and change-only file extraction work across POSIX/Windows/UNC paths", () => {
  assert.equal(normalizeSummaryFilePath("./src/../src/app.ts", "/repo"), "/repo/src/app.ts");
  assert.equal(normalizeSummaryFilePath("/repo/src/app.ts", "/repo"), "/repo/src/app.ts");
  assert.equal(normalizeSummaryFilePath("C:\\work\\a\\..\\b.ts"), "C:/work/b.ts");
  assert.equal(normalizeSummaryFilePath("\\\\server\\share\\dir\\..\\file.ts"), "//server/share/file.ts");

  const edit1 = toolRow(1, "Edit", {
    input: { file_path: "./src/app.ts", old_string: "a", new_string: "b" },
  });
  const edit2 = toolRow(2, "Edit", {
    input: { file_path: "/repo/src/../src/app.ts", old_string: "b", new_string: "c" },
  });
  const think = reasoningRow(3, "Refining edit");
  const changeItems = buildAssistantWorkRenderItems([think, edit1, edit2], SHOW_ALL_REASONING);

  assert.equal(
    formatAssistantSummaryStatistics(changeItems, { workspacePath: "/repo", completed: true }),
    "Thought and changed 1 file",
  );
  const changeFiles = getAssistantSummaryChangeFiles(changeItems, "/repo");
  assert.ok(changeFiles);
  assert.equal(changeFiles.files.length, 1);
  assert.equal(changeFiles.files[0]?.path, "/repo/src/app.ts");
  assert.equal(changeFiles.unresolved, 0);

  // Mixed categories return undefined from getAssistantSummaryChangeFiles and follow icon priority.
  const readCall = toolRow(4, "Read", { input: { file_path: "src/app.ts" } });
  const bashCall = toolRow(5, "Bash", { input: { command: "pnpm test" } });
  const replCall = toolRow(6, "js", { input: { code: "1+1" } });
  const mixedItems = buildAssistantWorkRenderItems([think, readCall, bashCall, edit1], SHOW_ALL_REASONING);
  assert.equal(getAssistantSummaryChangeFiles(mixedItems, "/repo"), undefined);
  assert.equal(
    getAssistantSummaryIconItem(mixedItems)?.kind === "row"
      ? (getAssistantSummaryIconItem(mixedItems) as { kind: "row"; row: ToolCallRow }).row.rowId
      : -1,
    1,
    "change beats run and explore in representative icon priority",
  );
  const withRepl = buildAssistantWorkRenderItems([readCall, edit1, replCall], SHOW_ALL_REASONING);
  assert.equal(
    (getAssistantSummaryIconItem(withRepl) as { kind: "row"; row: ToolCallRow }).row.rowId,
    6,
    "node-repl takes top icon priority",
  );
  const reasoningOnly = buildAssistantWorkRenderItems([think, reasoningRow(7, "Second thought")], SHOW_ALL_REASONING);
  assert.equal(getAssistantSummaryIconItem(reasoningOnly), undefined);
  assert.equal(
    formatAssistantSummaryStatistics(reasoningOnly, { completed: true }),
    "Thought (2 steps)",
  );
});

test("ConsecutiveSummaryGroup rolls live preview while active, switches to statistics on closure, and toggles via click/Enter/Space with Radix barrier", async () => {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);

  const renderGroup = async (options: {
    taskRunning: boolean;
    tailRowId: number;
    hasActiveItem: boolean;
    summaryText: string;
    contentKey: string;
    statistics: string;
  }) => {
    await act(async () => {
      root.render(
        <OrvletIntlProvider>
          <SummaryGroupBoundaryContext.Provider
            value={{ taskRunning: options.taskRunning, tailRowId: options.tailRowId }}
          >
            <ConsecutiveSummaryGroup
              contentKey={options.contentKey}
              refreshVersion={options.summaryText}
              statistics={options.statistics}
              lastRowId={4}
              hasActiveItem={options.hasActiveItem}
              summary={
                <Reasoning isStreaming={options.hasActiveItem} defaultOpen>
                  <ReasoningTrigger streamingText={options.summaryText} />
                  <ReasoningContent>{options.summaryText}</ReasoningContent>
                </Reasoning>
              }
            >
              <div data-testid="step-1">Step 1: Read src/app.ts</div>
              <div data-testid="step-2">Step 2: Ran pnpm test</div>
            </ConsecutiveSummaryGroup>
          </SummaryGroupBoundaryContext.Provider>
        </OrvletIntlProvider>,
      );
    });
  };

  try {
    // 1. Active tail group: collapsed rolling live preview with inert wrapper & suppressed reasoning chrome.
    await renderGroup({
      taskRunning: true,
      tailRowId: 4,
      hasActiveItem: true,
      summaryText: "Checking typecheck failures",
      contentKey: "row:4",
      statistics: "Thinking and running 4 commands",
    });

    const groupEl = container.querySelector<HTMLElement>("[data-consecutive-summary-group]");
    assert.ok(groupEl);
    assert.equal(groupEl.getAttribute("data-group-running"), "true");

    const trigger = container.querySelector<HTMLElement>("[data-summary-group-trigger]");
    assert.ok(trigger);
    assert.equal(trigger.getAttribute("aria-expanded"), "false");
    assert.equal(trigger.getAttribute("aria-label"), "Thinking and running 4 commands");

    const previewBox = container.querySelector<HTMLElement>("[data-summary-group-preview='true']");
    assert.ok(previewBox, "collapsed running tail group shows single rolling preview line");
    assert.equal(previewBox.hasAttribute("inert"), true, "preview container is inert");
    assert.equal(Boolean(container.querySelector("[data-summary-group-statistics]")), false);
    assert.ok(
      previewBox.querySelector("[data-reasoning-preview='true']"),
      "nested Reasoning respects SummaryPreviewContext",
    );
    assert.equal(
      Boolean(previewBox.querySelector("[data-summary-chevron]")),
      false,
      "nested preview suppresses inner chevron",
    );
    assert.equal(
      Boolean(previewBox.querySelector(`[data-testid="${TID_CHAT_REASONING_CONTENT}"]`)),
      false,
      "nested preview forces Reasoning closed and never mounts ReasoningContent",
    );

    // 2. Structural closure: a later boundary row moves tailRowId past lastRowId -> settled statistics header.
    await renderGroup({
      taskRunning: true,
      tailRowId: 5,
      hasActiveItem: false,
      summaryText: "**Done checking**\nAll tests passed",
      contentKey: "row:4",
      statistics: "Thought and ran 4 commands",
    });

    assert.equal(groupEl.getAttribute("data-group-running"), "false");
    assert.equal(Boolean(container.querySelector("[data-summary-group-preview='true']")), false);
    const statsEl = container.querySelector<HTMLElement>("[data-summary-group-statistics]");
    assert.ok(statsEl, "structurally closed group transitions to compact statistics header");
    assert.equal(statsEl.textContent, "Thought and ran 4 commands");
    assert.ok(container.querySelector("[data-summary-group-icon]"));

    // 3. Expand via click: reveals children and preserves Radix CSS-var reset barrier.
    await act(async () => trigger.click());
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    const controlsId = trigger.getAttribute("aria-controls");
    assert.ok(controlsId);
    const collapsibleContent = testDom.window.document.getElementById(controlsId);
    assert.ok(collapsibleContent);
    const barrierDiv = collapsibleContent.firstElementChild as HTMLElement | null;
    assert.ok(barrierDiv);
    assert.match(barrierDiv.className, /\[--radix-collapsible-content-height:initial\]/u);
    assert.match(barrierDiv.className, /\[--radix-collapsible-content-width:initial\]/u);
    assert.ok(container.querySelector('[data-testid="step-1"]'));
    assert.ok(container.querySelector('[data-testid="step-2"]'));

    // 4. Keyboard Space collapses and Enter expands cleanly.
    await act(async () => {
      trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: " ", bubbles: true }));
    });
    assert.equal(trigger.getAttribute("aria-expanded"), "false");

    await act(async () => {
      trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("SummaryPreviewContext is shared across reasoning.tsx and ToolSummaryRow.tsx, preserves resolveReasoningBoldLead, plain-text content, and 300ms delayed unmount", async () => {
  assert.strictEqual(
    SummaryPreviewContext,
    ToolSummaryPreviewContext,
    "reasoning.tsx and ToolSummaryRow.tsx export the exact same SummaryPreviewContext instance",
  );
  assert.equal(resolveReasoningBoldLead("**Inspecting loop**\nLine 2"), "Inspecting loop");

  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);

  try {
    // A. Inside SummaryPreviewContext: Reasoning + ToolSummaryRow suppress interactive chrome & shimmer.
    await act(async () => {
      root.render(
        <OrvletIntlProvider>
          <SummaryPreviewContext.Provider value={true}>
            <Reasoning isStreaming={false} defaultOpen duration={3}>
              <ReasoningTrigger streamingText={"**Inspecting loop**\nDetailed thoughts"} />
              <ReasoningContent>{"**Inspecting loop**\nDetailed thoughts"}</ReasoningContent>
            </Reasoning>
            <ToolSummaryRow
              animateContent={false}
              canToggle={true}
              contentKey="tool-1"
              disableContentAnimation={true}
              forceOpen={false}
              icon={<span data-testid="tool-icon">I</span>}
              isExpanded={false}
              kindLabel="Run"
              kindLabelClassName="font-medium text-foreground-subtlest"
              primaryText="pnpm test"
              showIcon={true}
              toggleAriaLabel="Toggle tool"
              toolId="tool-1"
            />
          </SummaryPreviewContext.Provider>
        </OrvletIntlProvider>,
      );
    });

    const reasoningPreview = container.querySelector<HTMLElement>("[data-reasoning-preview='true']");
    assert.ok(reasoningPreview, "ReasoningTrigger renders non-interactive preview wrapper");
    assert.equal(Boolean(container.querySelector(`[data-testid="${TID_CHAT_REASONING_TRIGGER}"]`)), false);
    assert.equal(Boolean(container.querySelector(`[data-testid="${TID_CHAT_REASONING_CONTENT}"]`)), false);
    assert.equal(Boolean(container.querySelector("[data-summary-chevron]")), false);
    const boldLeadEl = reasoningPreview.querySelector<HTMLElement>("[data-reasoning-bold-lead='true']");
    assert.equal(boldLeadEl?.textContent, "Inspecting loop", "bold lead preserved in preview mode");
    assert.match(
      boldLeadEl?.parentElement?.className ?? "",
      /animated-gradient-text/u,
      "settled preview thought label uses shimmer text",
    );

    const toolPreview = container.querySelector<HTMLElement>("[data-summary-preview='true']");
    assert.ok(toolPreview, "ToolSummaryRow renders non-interactive preview wrapper");
    assert.equal(toolPreview.getAttribute("role"), null);
    assert.match(
      toolPreview.querySelector(".tool-summary-kind-label")?.className ?? "",
      /animated-gradient-text/u,
      "ToolSummaryRow preview kind label uses shimmer text",
    );

    // B. SummaryIconOnlyContext renders only the tool icon.
    await act(async () => {
      root.render(
        <OrvletIntlProvider>
          <SummaryIconOnlyContext.Provider value={true}>
            <ToolSummaryRow
              animateContent={false}
              canToggle={true}
              contentKey="tool-2"
              disableContentAnimation={true}
              forceOpen={false}
              icon={<span data-testid="only-icon">ICON</span>}
              isExpanded={false}
              kindLabel="Read"
              kindLabelClassName="font-medium"
              primaryText="src/index.ts"
              showIcon={true}
              toggleAriaLabel="Toggle tool"
              toolId="tool-2"
            />
          </SummaryIconOnlyContext.Provider>
        </OrvletIntlProvider>,
      );
    });
    assert.ok(container.querySelector('[data-testid="only-icon"]'));
    assert.equal(Boolean(container.querySelector(".tool-summary-kind-label")), false);

    // C. Outside SummaryPreviewContext: normal Reasoning keeps bold lead, plain-text whitespace-pre-wrap content, and 300ms delayed unmount.
    const bodyText = "**Inspecting loop**\nLine 1\n  Indented line 2";
    function ReasoningStateProbe() {
      const { isOpen, shouldRenderContent } = useReasoning();
      return (
        <span
          data-testid="reasoning-state-probe"
          data-open={String(isOpen)}
          data-should-render-content={String(shouldRenderContent)}
        />
      );
    }
    await act(async () => {
      root.render(
        <OrvletIntlProvider>
          <Reasoning isStreaming={false} defaultOpen={false} duration={4}>
            <ReasoningStateProbe />
            <ReasoningTrigger streamingText={bodyText} />
            <ReasoningContent>{bodyText}</ReasoningContent>
          </Reasoning>
        </OrvletIntlProvider>,
      );
    });

    const probe = () => container.querySelector<HTMLElement>('[data-testid="reasoning-state-probe"]');
    const normalTrigger = container.querySelector<HTMLButtonElement>(
      `[data-testid="${TID_CHAT_REASONING_TRIGGER}"]`,
    );
    assert.ok(normalTrigger, "normal Reasoning renders interactive CollapsibleTrigger");
    assert.ok(normalTrigger.querySelector("[data-summary-chevron]"), "normal Reasoning renders chevron");
    assert.equal(
      normalTrigger.querySelector("[data-reasoning-bold-lead='true']")?.textContent,
      "Inspecting loop",
    );
    assert.equal(probe()?.getAttribute("data-should-render-content"), "false");

    // Open -> mounts plain-text whitespace-pre-wrap ReasoningContent.
    await act(async () => normalTrigger.click());
    assert.equal(probe()?.getAttribute("data-open"), "true");
    assert.equal(probe()?.getAttribute("data-should-render-content"), "true");
    const contentEl = container.querySelector<HTMLElement>(`[data-testid="${TID_CHAT_REASONING_CONTENT}"]`);
    assert.ok(contentEl);
    const plainTextNode = contentEl.querySelector<HTMLElement>(".whitespace-pre-wrap");
    assert.ok(plainTextNode, "expanded ReasoningContent uses plain-text whitespace-pre-wrap");
    assert.equal(plainTextNode.textContent, bodyText);

    // Close -> shouldRenderContent stays true for the 300ms Radix close animation window, then flips false.
    await act(async () => normalTrigger.click());
    assert.equal(probe()?.getAttribute("data-open"), "false");
    assert.equal(
      probe()?.getAttribute("data-should-render-content"),
      "true",
      "shouldRenderContent stays true during the 300ms collapse animation window",
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    assert.equal(
      probe()?.getAttribute("data-should-render-content"),
      "false",
      "shouldRenderContent resets after the 300ms delay so heavy DOM unmounts",
    );
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
