// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/pastTaskCitations.test.ts
// Row 1873 (specs/past-task-citations.md): a turn that drew on earlier tasks through search or
// memory cites each source task with a link that opens it and an option to delete it.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { settingsHarness } from "./settingsUiHarness.js";

const row = (toolName: string, input: unknown, text: string, status = "completed"): ConversationRow =>
  ({ kind: "toolCall", rowId: 1, toolName, input, output: { text }, status }) as unknown as ConversationRow;

const SEARCH = row(
  "SearchSessions",
  { query: "deploy" },
  JSON.stringify({
    status: "success",
    results: [
      { sessionId: "sess_deploy1", title: "Fix the deploy script", snippets: [] },
      { sessionId: "sess_current", title: "This task", snippets: [] },
    ],
  }),
);
const READ = row("ReadSessionContext", { sessionId: "sess_deploy1", query: "why" }, JSON.stringify({ status: "success", sessionId: "sess_deploy1", title: "Fix the deploy script", content: "..." }));
const RECALL = row(
  "MemoryRecall",
  { query: "ports" },
  '<recalled_memory name="ports" type="project" task="sess_ports9" source="x">\nPorts\nUse 8080.\n</recalled_memory>\n<recalled_memory name="mine" task="sess_current" source="x">\nSelf\n</recalled_memory>',
);

const AUTO_RECALL = {
  kind: "timelineMarker",
  rowId: 2,
  lane: "assistantWork",
  marker: { type: "memoryRecalled", names: ["a", "b", "c"], matchedBy: ["keywords", "keywords", "keywords"], summary: "Recalled", sourceTasks: ["sess_auto42", null, "sess_current"] },
} as unknown as ConversationRow;

test("citations come from reads, searches and recalled memory, once per task, never the current task", async () => {
  const { collectPastTaskCitations } = await import("../src/v4/pastTaskCitations.js");
  assert.deepEqual(collectPastTaskCitations([SEARCH, READ, RECALL], "sess_current"), [
    { taskId: "sess_deploy1", title: "Fix the deploy script", kinds: ["found", "read"] },
    { taskId: "sess_ports9", kinds: ["memory"] },
  ]);
  assert.deepEqual(collectPastTaskCitations([AUTO_RECALL], "sess_current"), [{ taskId: "sess_auto42", kinds: ["memory"] }], "automatic recall cites the task that wrote the memory");
  assert.deepEqual(collectPastTaskCitations([row("SearchSessions", {}, "{}"), row("ReadSessionContext", { sessionId: "sess_x" }, JSON.stringify({ status: "not_found" }))], null), []);
  assert.deepEqual(collectPastTaskCitations([row("MemoryRecall", {}, "x", "error")], null), []);
  assert.deepEqual(collectPastTaskCitations([row("Read", { file_path: "a" }, "text")], null), []);
});

test("the citation list links each task and deletes one after confirmation", async () => {
  const opened: string[] = [];
  const deleted: Array<Record<string, unknown>> = [];
  const env = await settingsHarness(async () => {
    const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
    const { ServiceProvider } = await import("../src/hooks/useServices.js");
    const { useConfirmDialogStore } = await import("../src/store/confirmDialogStore.js");
    const { ConversationTurnPastTasks } = await import("../src/v4/ConversationTurnPastTasks.js");
    const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
    useConfirmDialogStore.setState({ requestConfirmation: async () => true } as never);
    const services = { orvletTaskService: { deleteTask: async (params: Record<string, unknown>) => void deleted.push(params) } };
    return function Wrapped() {
      return createElement(
        OrvletIntlProvider,
        null,
        createElement(
          TabStoreProvider,
          null,
          createElement(
            ServiceProvider,
            { services: services as never },
            createElement(ConversationTurnPastTasks, {
              rows: [SEARCH, READ, RECALL],
              turnId: "t1",
              currentTaskId: "sess_current",
              workspacePath: "/work/project",
              onOpenTask: (taskId: string) => void opened.push(taskId),
            }),
          ),
        ),
      );
    };
  });
  try {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    const text = () => document.body.textContent ?? "";
    assert.match(text(), /Earlier tasks used/u);
    assert.match(text(), /Fix the deploy script/u);
    assert.match(text(), /found by search, read/u);
    assert.match(text(), /Earlier task ports9/u);
    assert.match(text(), /memory from/u);

    await env.click("v4-past-task-open-sess_deploy1");
    assert.deepEqual(opened, ["sess_deploy1"]);
    await env.click("v4-past-task-delete-sess_ports9");
    assert.deepEqual(deleted, [{ taskId: "sess_ports9", workspacePath: "/work/project" }]);
    assert.match(text(), /Deleted: Earlier task ports9/u);
    assert.equal(document.querySelector('[data-testid="v4-past-task-delete-sess_ports9"]'), null, "its link and delete option are gone");
  } finally {
    await env.dispose();
  }
});

test("a turn that used no earlier task shows nothing", async () => {
  const env = await settingsHarness(async () => {
    const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
    const { ServiceProvider } = await import("../src/hooks/useServices.js");
    const { ConversationTurnPastTasks } = await import("../src/v4/ConversationTurnPastTasks.js");
    const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
    return function Wrapped() {
      return createElement(
        OrvletIntlProvider,
        null,
        createElement(
          TabStoreProvider,
          null,
          createElement(ServiceProvider, { services: {} as never }, createElement(ConversationTurnPastTasks, { rows: [], turnId: "t2", workspacePath: "/work/project" })),
        ),
      );
    };
  });
  try {
    assert.equal(document.querySelector('[data-testid="v4-turn-past-tasks-t2"]'), null);
  } finally {
    await env.dispose();
  }
});
