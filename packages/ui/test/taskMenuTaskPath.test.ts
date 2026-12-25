// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/taskMenuTaskPath.test.ts
// Copy task path (specs/sidebar-organization.md, "Task menu"): with no task file the item is
// disabled and says why; a real path enables it.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement, Fragment, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TaskActionMenuContent } from "../src/TaskActionMenuContent.js";
import type { TaskActionMenuContentProps } from "../src/taskActionMenuTypes.js";
import enUS from "../src/i18n/locales/en-US.js";

const messages = enUS as Record<string, string>;
const noop = () => undefined;
const Item = ({ children, disabled }: { children: ReactNode; disabled?: boolean }) =>
  createElement("button", { disabled, "data-item": "" }, children);
const Separator = () => createElement("hr");
const Pass = ({ children }: { children: ReactNode }) => createElement(Fragment, null, children);

function render(path: string | null): string {
  const props: TaskActionMenuContentProps = {
    intl: { formatMessage: ({ id }) => messages[id] ?? id },
    isPinned: false,
    fileManagerLabel: "Open in Finder",
    taskSessionFile: { loading: false, path, exists: path !== null },
    taskNativeSessionLogFile: { loading: false, path: null, exists: false },
    Item,
    Separator,
    SubMenu: { Root: Pass, Trigger: Pass, Content: Pass },
    onTogglePinTask: noop,
    onStartRenameTask: noop,
    onArchiveTask: noop,
    onMarkTaskAsUnread: noop,
    onOpenTaskPathInFileManager: noop,
    onCopyWorkspacePath: noop,
    onCopyTaskPath: noop,
    onCopyTaskLogPath: noop,
  } as TaskActionMenuContentProps;
  return renderToStaticMarkup(createElement(TaskActionMenuContent, props));
}

function copyTaskPathButton(html: string): string {
  const match = /<button[^>]*>Copy task path<\/button>/u.exec(html);
  assert.ok(match, "Copy task path is shown");
  return match[0];
}

test("without a task file, Copy task path is disabled and says the task lives in the session database", () => {
  const html = render(null);
  assert.match(copyTaskPathButton(html), /disabled/u);
  assert.match(html, /title="This task is kept in the agent&#x27;s session database, not in a file of its own\."/u);
  assert.doesNotMatch(html, /\.orvlet-session/u);
});

test("a real task file enables Copy task path", () => {
  assert.doesNotMatch(copyTaskPathButton(render("/example/task.json")), /disabled/u);
});
