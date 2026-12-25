import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { TaskActionMenuContent } from "../src/TaskActionMenuContent.js";
import type { TaskActionMenuContentProps } from "../src/taskActionMenuTypes.js";
import enUS from "../src/i18n/locales/en-US.js";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
} from "../src/components/ui/dropdown-menu.js";

const messages = enUS as Record<string, string>;
const noop = () => undefined;
const Item: TaskActionMenuContentProps["Item"] = ({
  children,
  onSelect,
  disabled,
  title,
  ...props
}) => (
  // Keep click delivery even for disabled rows to verify the menu's admission guard.
  <button {...props} aria-disabled={disabled} title={title} onClick={onSelect}>
    {children}
  </button>
);
const Separator = () => <hr />;
const Group = ({ children }: { children: ReactNode }) => <section>{children}</section>;
const Trigger = ({ children }: { children: ReactNode }) => <h2>{children}</h2>;
const Content = ({ children }: { children: ReactNode }) => <div>{children}</div>;
const base: TaskActionMenuContentProps = {
  intl: { formatMessage: ({ id }) => messages[id] ?? id },
  isPinned: false,
  fileManagerLabel: "Finder",
  activeSessionId: "task-one",
  taskSessionFile: { loading: false, path: null, exists: false },
  taskNativeSessionLogFile: { loading: false, path: null, exists: false },
  Item,
  Separator,
  SubMenu: { Root: Group, Trigger, Content },
  onTogglePinTask: noop,
  onStartRenameTask: noop,
  onArchiveTask: noop,
  onMarkTaskAsUnread: noop,
  onOpenTaskPathInFileManager: noop,
  onCopyWorkspacePath: noop,
  onCopyTaskPath: noop,
  onCopyTaskLogPath: noop,
};

async function fixture(overrides: Partial<TaskActionMenuContentProps>) {
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => root.render(<TaskActionMenuContent {...base} {...overrides} />));
  const button = (label: string) => {
    const result = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (node) => node.textContent === label,
    );
    assert.ok(result, `${label} remains available`);
    return result;
  };
  return { container, button, close: () => act(async () => root.unmount()) };
}

test("grouped actions invoke their supplied owners once and retain advanced actions", async () => {
  const selected: string[] = [];
  const run = (name: string) => () => {
    selected.push(name);
  };
  const f = await fixture({
    onStartRenameTask: run("rename"),
    onTogglePinTask: run("pin"),
    onArchiveTask: run("archive"),
    onStartSideChat: run("side"),
    onContinueInNewChat: run("chat"),
    onContinueInNewWorktree: run("worktree"),
    onScheduleTask: run("schedule"),
    onPublishConversation: run("share"),
    onShareReadOnlyLink: run("read-only-share"),
    onCopyTaskLink: run("link"),
    onCopyConversationAsMarkdown: run("markdown"),
    onCopyWorkspacePath: run("directory"),
    onOpenInSplitPane: run("pane"),
    onOpenInNewWindow: run("window"),
    onOpenTaskPathInFileManager: run("finder"),
    onMarkTaskAsUnread: run("unread"),
    onExportConversation: run("export"),
    onOpenDeliverables: run("outputs"),
    onSaveAsRecipe: run("recipe"),
    onShowWalkthrough: run("walkthrough"),
    onOpenTaskFeedback: run("feedback"),
    onDeleteTask: run("delete"),
    replayItems: <Item onSelect={run("replay")}>Replay…</Item>,
    openInItems: <Item onSelect={run("editor")}>Editor</Item>,
    lifecycle: {
      isCompleted: false,
      onToggleCompleted: run("complete"),
      onTurnIntoSkill: run("skill"),
    },
  });
  try {
    assert.deepEqual(
      [...f.container.querySelectorAll(":scope > section > h2")].map((n) => n.textContent),
      ["Continue in", "Copy", "Open in", "Advanced"],
    );
    const advanced = [...f.container.querySelectorAll("section")].find(
      (n) => n.querySelector(":scope > h2")?.textContent === "Advanced",
    )!;
    assert.ok(advanced.textContent?.includes("Developer"));
    assert.ok(advanced.textContent?.includes("Replay…"));
    assert.equal(f.container.firstElementChild?.textContent, messages["taskList.rename"]);
    assert.equal(f.container.lastElementChild?.textContent, "Delete task…");
    const pairs = [
      [messages["taskList.rename"]!, "rename"],
      [messages["taskList.pin"]!, "pin"],
      ["Side chat", "side"],
      ["New chat", "chat"],
      ["New worktree…", "worktree"],
      ["Schedule…", "schedule"],
      ["Share…", "share"],
      ["Share read-only link…", "read-only-share"],
      ["Task link", "link"],
      [messages["conversationExport.copyAsMarkdown"]!, "markdown"],
      ["Working directory", "directory"],
      ["Open in right pane (empty)", "pane"],
      [messages["taskList.openInNewWindow"]!, "window"],
      ["Finder", "finder"],
      [messages["taskList.markAsUnread"]!, "unread"],
      [messages["conversationExport.exportEllipsis"]!, "export"],
      ["Deliverables…", "outputs"],
      ["Save as recipe…", "recipe"],
      ["Walkthrough…", "walkthrough"],
      [messages["taskList.feedback"]!, "feedback"],
      ["Replay…", "replay"],
      ["Editor", "editor"],
      [messages["taskQuickActions.markCompleted"]!, "complete"],
      [messages["taskQuickActions.turnIntoSkill"]!, "skill"],
      [messages["taskList.archive"]!, "archive"],
      ["Delete task…", "delete"],
    ];
    for (const [label] of pairs) await act(async () => f.button(label!).click());
    assert.deepEqual(
      selected,
      pairs.map(([, owner]) => owner),
    );
    for (const icon of f.container.querySelectorAll("svg"))
      assert.equal(icon.getAttribute("aria-hidden"), "true");
  } finally {
    await f.close();
  }
});

test("unavailable actions explain their reason and never dispatch", async () => {
  let calls = 0;
  const blocked = () => {
    calls++;
  };
  const f = await fixture({
    onStartSideChat: blocked,
    sideChatDisabledReason: "This task cannot start a side chat.",
    onContinueInNewChat: blocked,
    continueInNewChatDisabledReason: "Wait for a completed turn.",
    onContinueInNewWorktree: blocked,
    continueInNewWorktreeDisabledReason: "Worktrees need a local Git workspace.",
    onScheduleTask: blocked,
    scheduleTaskDisabledReason: "Scheduling is unavailable here.",
    onOpenInSplitPane: blocked,
    openInSplitPaneDisabled: true,
    onOpenTaskPathInFileManager: blocked,
    fileManagerDisabledReason: "The workspace is on another computer.",
  });
  try {
    for (const label of [
      "Side chat",
      "New chat",
      "New worktree…",
      "Schedule…",
      "Open in right pane (empty)",
      "Finder",
    ]) {
      const row = f.button(label);
      assert.equal(row.getAttribute("aria-disabled"), "true");
      assert.ok(row.title.length > 0, `${label} has a reason`);
      assert.equal(row.parentElement?.title, row.title);
      await act(async () => row.click());
    }
    assert.equal(calls, 0);
  } finally {
    await f.close();
  }
});

test("the header move action uses its Move to right pane label and explains split-group limits", async () => {
  let moves = 0;
  const reason =
    "This chat is already in a split group or there is no room for another pane.";
  const headerProps: Partial<TaskActionMenuContentProps> = {
    onOpenInSplitPane: () => {
      moves++;
    },
    openInSplitPaneLabel: "Move to right pane",
    openInSplitPaneDisabledReason: reason,
  };
  const enabled = await fixture(headerProps);
  try {
    assert.doesNotMatch(enabled.container.textContent!, /Open in right pane/u);
    const row = enabled.button("Move to right pane");
    assert.notEqual(row.getAttribute("aria-disabled"), "true");
    await act(async () => row.click());
    assert.equal(moves, 1, "the move action reaches the pane owner once");
  } finally {
    await enabled.close();
  }
  const blocked = await fixture({ ...headerProps, openInSplitPaneDisabled: true });
  try {
    const row = blocked.button("Move to right pane");
    assert.equal(row.getAttribute("aria-disabled"), "true");
    assert.equal(row.title, reason, "the existing split arrangement explains its limitation");
    assert.equal(row.parentElement?.title, reason);
    await act(async () => row.click());
    assert.equal(moves, 1, "a blocked move never dispatches");
  } finally {
    await blocked.close();
  }
});

test("read-only and missing-session guards cover continuation and copy-link dispatch", async () => {
  for (const state of [
    { disableTaskActions: true, disabledReason: "Read-only task window." },
    { activeSessionId: null },
  ]) {
    let calls = 0;
    const blocked = () => {
      calls++;
    };
    const f = await fixture({
      ...state,
      onStartSideChat: blocked,
      onContinueInNewChat: blocked,
      onContinueInNewWorktree: blocked,
      onScheduleTask: blocked,
      onCopyTaskLink: blocked,
    });
    try {
      for (const label of ["Side chat", "New chat", "New worktree…", "Schedule…", "Task link"]) {
        const row = f.button(label);
        assert.equal(row.getAttribute("aria-disabled"), "true");
        assert.ok(row.title);
        await act(async () => row.click());
      }
      assert.equal(calls, 0);
    } finally {
      await f.close();
    }
  }
});

test("mobile omits desktop placement and applications while fallback hosts retain copy and archive", async () => {
  const f = await fixture({
    hideMobileUnsupportedActions: true,
    SubMenu: undefined,
    onOpenInSplitPane: noop,
    onOpenInNewWindow: noop,
    openInItems: <Item>Editor</Item>,
  });
  try {
    assert.doesNotMatch(
      f.container.textContent!,
      /Finder|Editor|Open in right pane|Open in new window/u,
    );
    assert.ok(f.button("Working directory"));
    assert.ok(f.button(messages["taskList.archive"]!));
    assert.ok(f.button("Copy task path"));
  } finally {
    await f.close();
  }
});

test("real dropdown submenus support keyboard entry, action selection and focus restoration", async () => {
  const root = createRoot(document.getElementById("root")!);
  let copied = 0;
  const key = async (target: Element, value: string) =>
    act(async () => {
      target.dispatchEvent(
        new testDom.window.KeyboardEvent("keydown", { key: value, bubbles: true }),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  try {
    await act(async () =>
      root.render(
        <DropdownMenu>
          <DropdownMenuTrigger>Task actions</DropdownMenuTrigger>
          <DropdownMenuContent>
            <TaskActionMenuContent
              {...base}
              Item={DropdownMenuItem}
              Separator={DropdownMenuSeparator}
              SubMenu={{
                Root: DropdownMenuSub,
                Trigger: DropdownMenuSubTrigger,
                Content: DropdownMenuSubContent,
              }}
              onCopyTaskLink={() => {
                copied++;
              }}
            />
          </DropdownMenuContent>
        </DropdownMenu>,
      ),
    );
    const trigger = document.querySelector<HTMLButtonElement>("[data-slot=dropdown-menu-trigger]")!;
    await key(trigger, "Enter");
    const copy = [
      ...document.querySelectorAll<HTMLElement>("[data-slot=dropdown-menu-sub-trigger]"),
    ].find((row) => row.textContent === "Copy");
    assert.ok(copy);
    await act(async () => copy.focus());
    await key(copy, "ArrowRight");
    const link = document.querySelector<HTMLElement>('[data-testid="task-copy-link"]');
    assert.ok(link);
    assert.equal(document.activeElement, link);
    await key(link, "Enter");
    assert.equal(copied, 1);
    assert.equal(document.querySelector("[role=menu]"), null);
    assert.equal(document.activeElement, trigger);
    await key(trigger, "Enter");
    await key(document.querySelector("[role=menu]")!, "Escape");
    assert.equal(document.querySelector("[role=menu]"), null);
    assert.equal(document.activeElement, trigger);
  } finally {
    await act(async () => root.unmount());
  }
});
