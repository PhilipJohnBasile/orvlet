// Screen-reader coverage (specs/keyboard-navigation.md, "Screen readers"): axe-core rules against
// rendered key components, and unit tests of the live announcer and the task status observer.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import enUS from "../src/i18n/locales/en-US.js";
import { ToastMessageView } from "../src/components/ui/toast.js";
import { PermissionDialog } from "../src/PermissionDialog.js";
import {
  ANNOUNCE_BATCH_MS,
  ANNOUNCE_DEDUPE_MS,
  createLiveAnnouncer,
} from "../src/lib/liveAnnouncer.js";
import {
  collectTaskStatusAnnouncements,
  formatTaskStatusAnnouncement,
  type TaskStatusIndexSnapshot,
  type TaskStatusMemory,
} from "../src/lib/taskStatusAnnouncements.js";
import { formatTaskRowStateText } from "../src/lib/taskListItemPresentation.js";

const require = createRequire(import.meta.url);
const axeSource: string = (require("axe-core") as { source: string }).source;

interface AxeViolation {
  id: string;
  help: string;
  nodes: { html: string }[];
}

/** Runs axe-core in a jsdom window against static markup. Color contrast needs layout and is skipped. */
async function axeViolations(markup: string): Promise<AxeViolation[]> {
  const dom = new JSDOM(
    `<!doctype html><html lang="en"><head><title>Test</title></head><body><main>${markup}</main></body></html>`,
    { runScripts: "outside-only", pretendToBeVisual: true },
  );
  try {
    dom.window.eval(axeSource);
    const axe = (dom.window as unknown as {
      axe: {
        run: (
          context: unknown,
          options: unknown,
        ) => Promise<{ violations: AxeViolation[] }>;
      };
    }).axe;
    const result = await axe.run(dom.window.document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "best-practice"] },
      rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
    });
    return result.violations;
  } finally {
    dom.window.close();
  }
}

function describeViolations(violations: AxeViolation[]): string {
  return violations
    .map((violation) => `${violation.id}: ${violation.help}\n  ${violation.nodes.map((node) => node.html).join("\n  ")}`)
    .join("\n");
}

function render(element: ReactElement): string {
  return renderToStaticMarkup(createElement(OrvletIntlProvider, null, element));
}

test("the axe harness reports an unnamed icon button and a selected list item", async () => {
  // Guards against a vacuous check: the same harness must fail known-bad markup.
  const ids = (await axeViolations(
    '<button type="button"><svg width="16" height="16"></svg></button><ul><li tabindex="0" aria-selected="true">Row</li></ul>',
  )).map((violation) => violation.id);
  assert.ok(ids.includes("button-name"), ids.join(","));
  assert.ok(ids.includes("aria-allowed-attr"), ids.join(","));
});

test("toasts with an action and a close button pass axe", async () => {
  const markup = render(
    createElement(
      "div",
      null,
      createElement(ToastMessageView, {
        item: {
          id: 1,
          message: "Could not archive task\nThe project is read-only.",
          durationMs: 3000,
          position: "top-right",
          variant: "warning",
          actionLabel: "Retry",
          dismissible: true,
        },
        visible: true,
      }),
      createElement(ToastMessageView, {
        item: { id: 2, message: "Copied", durationMs: 3000, position: "top-center" },
        visible: true,
      }),
    ),
  );
  const violations = await axeViolations(markup);
  assert.equal(violations.length, 0, describeViolations(violations));
  assert.match(markup, /aria-label="Close"/);
});

test("the approval panel is a named region whose options pass axe", async () => {
  const markup = render(
    createElement(PermissionDialog, {
      request: {
        type: "permission_request",
        taskId: "task-1",
        traceId: "trace-1" as never,
        requestId: "request-1",
        description: "Run a shell command",
        kind: "execute",
        title: "Bash",
        options: [
          { optionId: "allow", kind: "allow_once", name: "Allow" },
          { optionId: "deny", kind: "reject_once", name: "Deny" },
        ],
        raw: { toolName: "Bash", rawInput: { command: "ls -la" } },
      },
      onRespond: () => {},
      workspacePath: "/tmp/project",
    }),
  );
  const violations = await axeViolations(markup);
  assert.equal(violations.length, 0, describeViolations(violations));
  const dom = new JSDOM(markup);
  const region = dom.window.document.querySelector("section[data-testid='permission-panel']");
  assert.ok(region, "panel is a section");
  const titleId = region.getAttribute("aria-labelledby");
  assert.ok(titleId && dom.window.document.getElementById(titleId)?.textContent?.trim());
  const options = [...dom.window.document.querySelectorAll("[role='option']")];
  assert.ok(options.length >= 2);
  assert.equal(options.filter((option) => option.getAttribute("aria-selected") === "true").length, 1);
  for (const option of options) {
    assert.ok(option.getAttribute("aria-label")?.trim(), "every option has a name");
    const describedBy = option.getAttribute("aria-describedby");
    if (describedBy) assert.ok(dom.window.document.getElementById(describedBy));
  }
});

test("task rows speak the state their dots and spinners show", () => {
  const format = (id: string) => enUS[id] ?? id;
  assert.equal(formatTaskRowStateText("loading", false, format), "Running");
  assert.equal(formatTaskRowStateText("unread", true, format), "Unread, Selected");
  assert.equal(formatTaskRowStateText("error", false, format), "Failed");
  assert.equal(formatTaskRowStateText("none", false, format), "");
});

function fakeScheduler() {
  let now = 0;
  const timers: { at: number; callback: () => void }[] = [];
  return {
    scheduler: {
      now: () => now,
      setTimeout: (callback: () => void, ms: number) => {
        timers.push({ at: now + ms, callback });
        return timers.length;
      },
    },
    advance(ms: number) {
      now += ms;
      for (const timer of timers.splice(0).sort((left, right) => left.at - right.at)) {
        if (timer.at <= now) timer.callback();
        else timers.push(timer);
      }
    },
  };
}

test("the live announcer batches, deduplicates and keeps polite and assertive apart", () => {
  const dom = new JSDOM("<!doctype html><body></body>");
  const clock = fakeScheduler();
  const announcer = createLiveAnnouncer(dom.window.document, clock.scheduler);
  announcer.announce("Task A finished");
  announcer.announce("Task B finished");
  announcer.announce("Task A finished");
  announcer.announce("Approval needed in Task C: Run ls", "assertive");
  const polite = dom.window.document.getElementById("orvlet-live-region-polite");
  const assertive = dom.window.document.getElementById("orvlet-live-region-assertive");
  assert.equal(polite?.getAttribute("role"), "status");
  assert.equal(polite?.getAttribute("aria-live"), "polite");
  assert.equal(polite?.getAttribute("aria-atomic"), "true");
  assert.equal(assertive?.getAttribute("role"), "alert");
  // Regions exist and are empty before the text arrives, so VoiceOver notices the change.
  assert.equal(polite?.textContent, "");
  clock.advance(ANNOUNCE_BATCH_MS);
  assert.equal(polite?.textContent, "Task A finished. Task B finished");
  assert.equal(assertive?.textContent, "Approval needed in Task C: Run ls");

  // Within the dedupe window the same sentence is dropped; after it, it is spoken again.
  announcer.announce("Task A finished");
  clock.advance(ANNOUNCE_BATCH_MS);
  assert.equal(polite?.textContent, "Task A finished. Task B finished");
  clock.advance(ANNOUNCE_DEDUPE_MS);
  announcer.announce("Task A finished");
  assert.equal(polite?.textContent, "", "cleared so the repeat is spoken");
  clock.advance(ANNOUNCE_BATCH_MS);
  assert.equal(polite?.textContent, "Task A finished");
  assert.equal(dom.window.document.querySelectorAll("[data-orvlet-live-region]").length, 2);
});

function index(
  sessions: TaskStatusIndexSnapshot["sessions"],
  overrides: Partial<TaskStatusIndexSnapshot> = {},
): TaskStatusIndexSnapshot {
  return { workspacePath: "/p", sessions, ...overrides };
}

test("task status announcements: first snapshot is silent, then transitions are spoken once", () => {
  const memory: TaskStatusMemory = new Map();
  assert.deepEqual(
    collectTaskStatusAnnouncements(memory, [
      index([
        { sessionId: "a", title: "Refactor", phase: "running" },
        {
          sessionId: "b",
          title: "Docs",
          phase: "running",
          pendingInteraction: { interactionId: "i1", kind: "permission", toolName: "Bash" },
        },
      ]),
    ]),
    [],
  );

  const pendingApproval = {
    sessionId: "a",
    title: "Refactor",
    phase: "running" as const,
    pendingInteraction: { interactionId: "i2", kind: "permission" as const, toolName: "Bash" },
  };
  assert.deepEqual(
    collectTaskStatusAnnouncements(memory, [
      index([
        pendingApproval,
        { sessionId: "b", title: "Docs", phase: "error" },
        { sessionId: "c", title: "Tests", phase: "running" },
      ]),
    ]),
    [
      { kind: "approval", title: "Refactor", toolName: "Bash" },
      { kind: "failed", title: "Docs" },
    ],
  );
  // The same pending interaction in a later frame is not repeated.
  assert.deepEqual(
    collectTaskStatusAnnouncements(memory, [
      index([
        pendingApproval,
        { sessionId: "b", title: "Docs", phase: "error" },
        {
          sessionId: "c",
          title: "Tests",
          phase: "running",
          pendingInteraction: { interactionId: "q1", kind: "userInput" },
        },
      ]),
    ]),
    [{ kind: "question", title: "Tests" }],
  );
  assert.deepEqual(
    collectTaskStatusAnnouncements(memory, [
      index([
        { sessionId: "a", title: "Refactor", phase: "completedSuccess" },
        { sessionId: "b", title: "Docs", phase: "error" },
        { sessionId: "c", title: "Tests", phase: "completedInterrupted" },
      ]),
    ]),
    [
      { kind: "finished", title: "Refactor" },
      { kind: "stopped", title: "Tests" },
    ],
  );
});

test("task status announcements keep remote and local indexes with the same path apart", () => {
  const memory: TaskStatusMemory = new Map();
  collectTaskStatusAnnouncements(memory, [
    index([{ sessionId: "a", title: "Local", phase: "running" }]),
  ]);
  // A remote index at the same path is a different index: its first snapshot is silent.
  assert.deepEqual(
    collectTaskStatusAnnouncements(memory, [
      index([{ sessionId: "a", title: "Local", phase: "running" }]),
      index([{ sessionId: "a", title: "Remote", phase: "completedSuccess" }], {
        workspaceIdentity: "ssh://host/p",
        endpointKey: "remote-1",
      }),
    ]),
    [],
  );
});

test("task status announcements use English text and the right politeness", () => {
  const format = (descriptor: { id: string }, values?: Record<string, string | number>) => {
    let message = enUS[descriptor.id] ?? descriptor.id;
    for (const [key, value] of Object.entries(values ?? {})) {
      message = message.replaceAll(`{${key}}`, String(value));
    }
    return message;
  };
  const describe = (toolName: string | undefined) => `Run ${toolName ?? "a tool"}`;
  assert.deepEqual(
    formatTaskStatusAnnouncement({ kind: "approval", title: "Refactor", toolName: "Bash" }, format, describe),
    { message: "Approval needed in Refactor: Run Bash", politeness: "assertive" },
  );
  assert.deepEqual(formatTaskStatusAnnouncement({ kind: "finished", title: "" }, format, describe), {
    message: "New task finished",
    politeness: "polite",
  });
  assert.equal(
    formatTaskStatusAnnouncement({ kind: "failed", title: "Docs" }, format, describe).politeness,
    "assertive",
  );
});

test("side-pane tabs keep the close button beside the tab, not inside it, and pass axe", async () => {
  const { DndContext } = await import("@dnd-kit/core");
  const { SortableContext } = await import("@dnd-kit/sortable");
  const { Tabs, TabsList } = await import("../src/components/ui/tabs.js");
  const { SortableSidePaneTabTrigger } = await import("../src/app-shell/SidePaneTabTrigger.js");
  const noop = () => {};
  const markup = render(
    createElement(
      Tabs,
      { value: "git" },
      createElement(
        TabsList,
        { "aria-label": "Side pane tabs" },
        createElement(
          DndContext,
          null,
          createElement(
            SortableContext,
            { items: ["git"] },
            createElement(SortableSidePaneTabTrigger, {
              tab: { id: "git", type: "git" },
              title: "Review",
              closeTabLabel: "Close Review",
              closeTabMenuLabel: "Close tab",
              closeOtherTabsLabel: "Close other tabs",
              closeAllTabsLabel: "Close all tabs",
              diffBadgeLabel: "Diff",
              isActive: true,
              onActivateTab: noop,
              onCloseTab: noop,
              onCloseOtherTabs: noop,
              onCloseAllTabs: noop,
              canCloseOtherTabs: false,
            }),
          ),
        ),
      ),
    ),
  );
  const dom = new JSDOM(`<body>${markup}</body>`);
  const tab = dom.window.document.querySelector('[role="tab"]');
  assert.ok(tab, markup);
  assert.equal(tab.querySelector("button"), null, "no button inside the tab");
  assert.equal(tab.getAttribute("aria-keyshortcuts"), "Delete");
  const close = dom.window.document.querySelector("[data-side-pane-tab-close]");
  assert.ok(close, "the close button is rendered beside the tab");
  assert.equal(close.getAttribute("tabindex"), "-1");
  assert.equal(close.getAttribute("aria-hidden"), "true");
  dom.window.close();
  // The drag instructions and the tab panel that these ids point to are rendered by DndContext
  // and Tabs outside this static fragment (the real app passes axe with them present).
  const fragment = markup.replace(/ aria-(describedby|controls)="[^"]*"/g, "");
  const violations = await axeViolations(fragment);
  assert.equal(violations.length, 0, describeViolations(violations));
});

test("the axe harness reports a button nested in a tab and a button inside a tab list", async () => {
  const nested = (await axeViolations(
    '<div role="tablist" aria-label="T"><div role="tab" tabindex="0" aria-selected="true">A<button aria-label="Close A">x</button></div></div>',
  )).map((violation) => violation.id);
  assert.ok(nested.includes("nested-interactive"), nested.join(","));
  const sibling = (await axeViolations(
    '<div role="tablist" aria-label="T"><div role="presentation"><div role="tab" tabindex="0" aria-selected="true">A</div><button aria-label="Close A">x</button></div></div>',
  )).map((violation) => violation.id);
  assert.ok(sibling.includes("aria-required-children"), sibling.join(","));
});
