// specs/task-history-deletion.md, "Forks": the delete confirmation says forks keep their own copy,
// with the number of forks the window's task list holds in the same workspace.
// Run: pnpm exec tsx --test packages/ui/test/taskDeleteForkNote.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { OrvletIntlProvider, useOrvletIntl, type IntlInstance } from "../src/i18n/IntlProvider.js";
import { useTaskQueryCacheStore } from "../src/store/taskQueryCacheStore.js";
import messages from "../src/i18n/locales/en-US.ts";
import { countTaskForks, taskDeleteForkNote } from "../src/lib/taskDeleteForkNote.ts";

const task = { taskId: "ses_parent", workspacePath: "/work/a" };

test("forks are counted only in the task's own workspace key", () => {
  const tasks = [
    { taskId: "ses_fork1", workspacePath: "/work/a", forkedFromTaskId: "ses_parent" },
    { taskId: "ses_fork2", workspacePath: "/work/a", forkedFromTaskId: "ses_parent" },
    { taskId: "ses_other", workspacePath: "/work/a", forkedFromTaskId: "ses_else" },
    { taskId: "ses_remote", workspacePath: "/work/a", workspaceIdentity: "remote-1", forkedFromTaskId: "ses_parent" },
  ];
  assert.equal(countTaskForks(task, tasks), 2);
  assert.equal(countTaskForks({ ...task, workspaceIdentity: "remote-1" }, tasks), 1);
});

function getCatalog() {
  let intl: IntlInstance | undefined;
  function ReadCatalog() {
    intl = useOrvletIntl().intl;
    return null;
  }
  renderToStaticMarkup(createElement(OrvletIntlProvider, { children: createElement(ReadCatalog) }));
  assert.ok(intl);
  return intl;
}

test("the real delete confirmation names one and multiple forks without exposing formatting syntax", (t) => {
  const intl = getCatalog();
  const previous = useTaskQueryCacheStore.getState().taskMetaByEntityKey;
  t.after(() => useTaskQueryCacheStore.setState({ taskMetaByEntityKey: previous }));
  const note = messages["confirmDialog.taskDeleteForks" as keyof typeof messages];
  for (const count of [0, 1, 2]) {
    const rows = Array.from({ length: count }, (_, i) => [
      String(i), { ...task, taskId: "fork_" + i, forkedFromTaskId: task.taskId },
    ]);
    useTaskQueryCacheStore.setState({ taskMetaByEntityKey: Object.fromEntries(rows) as typeof previous });
    const prefix = ["", "This chat has 1 fork. ", "This chat has 2 forks. "][count];
    assert.equal(taskDeleteForkNote(intl, task), prefix + note);
  }
});

test("English count messages keep surrounding text and ordinary replacements are literal", () => {
  const intl = getCatalog();
  const format = (id: string, count: number) => intl.formatMessage({ id }, { count });
  assert.equal(format("chat.queue.chip.attachments", 0), "0 attachments");
  assert.equal(format("chat.queue.chip.attachments", 1), "1 attachment");
  assert.equal(format("soundPreview.usedBy", 1), "1 clip");
  assert.equal(format("soundPreview.usedBy", 42), "42 clips");
  assert.equal(format("automations.clearFinished.description", 1),
    "This deletes 1 completed or failed task. Running and paused tasks are kept.");
  assert.equal(format("automations.clearFinished.description", 3),
    "This deletes 3 completed or failed tasks. Running and paused tasks are kept.");
  assert.equal(intl.formatMessage({ id: "browser.guestFailed.detail" }, { reason: "$& {exitCode}", exitCode: 9 }),
    "Renderer: $& {exitCode} (exit code 9)");
});
