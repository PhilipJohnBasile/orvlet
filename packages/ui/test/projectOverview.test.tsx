// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/projectOverview.test.tsx
// Project overview of what needs the user across a lead task's worker threads (ledger row 1837;
// specs/lead-worker-orchestration.md, "Project overview"): the threads waiting on approval, blocked, or
// with a PR to review, the project's notification replacing the per-thread ones, and the panel rendered
// in jsdom.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import type { PullRequestWatchView, TaskNotificationPayload } from "@orvlet/shared";
import {
  buildProjectOverview,
  coalesceWorkerNotification,
  summarizeProjectOverview,
  type OverviewTaskLike,
} from "../src/project-overview/projectOverviewModel.ts";

const DOM_GLOBALS = [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "HTMLButtonElement",
  "Node",
  "Element",
  "Event",
  "KeyboardEvent",
  "MouseEvent",
  "FocusEvent",
  "CustomEvent",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "MutationObserver",
  "ResizeObserver",
  "customElements",
  "SVGElement",
  "DocumentFragment",
  "ShadowRoot",
  "CSSStyleSheet",
  "localStorage",
  "sessionStorage",
  "matchMedia",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

type Render = (element: unknown) => Promise<void>;

async function withDom(run: (dom: JSDOM, render: Render, container: HTMLElement) => Promise<void>) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  const win = dom.window as unknown as Record<string, unknown>;
  if (!win.matchMedia) {
    win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  }
  if (!win.ResizeObserver) {
    win.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  // jsdom has no layout: report every element as rendered so the ⇧⌘Y visibility check passes.
  Object.defineProperty(dom.window.HTMLElement.prototype, "offsetParent", {
    configurable: true,
    get() {
      return dom.window.document.body;
    },
  });
  dom.window.HTMLElement.prototype.scrollIntoView = () => undefined;
  const prior = new Map(DOM_GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of DOM_GLOBALS) {
    const value =
      name === "IS_REACT_ACT_ENVIRONMENT"
        ? true
        : typeof win[name] === "function" && /^[a-z]/u.test(name)
          ? (win[name] as (...args: unknown[]) => unknown).bind(dom.window)
          : win[name];
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.tsx");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await run(
      dom,
      async (element) => {
        await act(async () => root.render(createElement(OrvletIntlProvider, null, element as never)));
        await settle();
      },
      container,
    );
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  }
}

/** Lets rAF focus effects run (jsdom's visual mode ticks every ~16 ms). */
async function settle(ms = 50) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function click(dom: JSDOM, target: Element) {
  await act(async () => {
    target.dispatchEvent(new dom.window.MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
    target.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    target.dispatchEvent(new dom.window.MouseEvent("pointerup", { bubbles: true, cancelable: true }));
    target.dispatchEvent(new dom.window.MouseEvent("mouseup", { bubbles: true, cancelable: true }));
    target.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
  });
}



const LEAD = "lead-1";
const WS = { workspacePath: "/work/app" };

function task(taskId: string, overrides: Partial<OverviewTaskLike> = {}): OverviewTaskLike {
  return { taskId, title: `Thread ${taskId}`, ...WS, parentTaskId: LEAD, updatedAt: Number(taskId.replace(/\D/gu, "")) || 1, ...overrides };
}

function watch(taskId: string, overrides: Partial<PullRequestWatchView> & { state?: "open" | "closed" | "merged"; reviewDecision?: string | null } = {}): PullRequestWatchView {
  const { state = "open", reviewDecision = null, ...rest } = overrides;
  return {
    watchId: `w-${taskId}`,
    taskId,
    ...WS,
    workspaceKey: WS.workspacePath,
    repository: { host: "github.com", owner: "o", repo: "r" },
    number: 12,
    url: "https://github.com/o/r/pull/12",
    title: "PR",
    headRefName: "h",
    baseRefName: "main",
    reactions: { ci: false, conflict: false, review: false },
    autoMerge: { enabled: false, method: "squash" },
    signals: {} as never,
    reviewCursor: 0,
    createdAt: 1,
    updatedAt: 1,
    facts: { state, isDraft: false, headSha: "a", baseSha: "b", reviewDecision, mergeable: "UNKNOWN", mergeStateStatus: null, checks: [], reviewCommentIds: [], fetchedAt: 1 },
    status: "review-pending",
    ownedByThisHost: true,
    leaseHeldElsewhere: false,
    ...rest,
  } as PullRequestWatchView;
}

test("row 1837: the overview lists threads waiting on approval, blocked, and with a PR to review", () => {
  const overview = buildProjectOverview({
    leadTaskId: LEAD,
    ...WS,
    tasks: [
      task("t1", { pendingInteraction: { interactionId: "i1", kind: "permission", toolName: "Bash" } }),
      task("t2", { pendingInteraction: { interactionId: "i2", kind: "userInput" } }),
      task("t3", { status: "error", lastError: { message: "Model refused the request" } }),
      task("t4"),
      task("t5", { workerWorkflow: { version: 1, records: [{ gate: "review", result: "changes_requested", evidence: "see PR", requestId: "r1", verifiedAt: 1 }] } }),
      task("t6"),
      task("t7", { archived: true, pendingInteraction: { interactionId: "i7", kind: "permission" } }),
      { ...task("other", { pendingInteraction: { interactionId: "i8", kind: "permission" } }), parentTaskId: "someone-else" },
      { ...task("t9", { pendingInteraction: { interactionId: "i9", kind: "permission" } }), workspacePath: "/elsewhere" },
    ],
    watches: [watch("t4"), watch("t6", { reviewDecision: "CHANGES_REQUESTED" }), watch("t1"), watch("t4", { updatedAt: 0 })],
  });
  assert.equal(overview.workerCount, 6, "own project, direct children, not archived");
  assert.deepEqual(overview.groups.approval.map((i) => [i.taskId, i.detail]), [["t1", "Wants to use Bash"]]);
  assert.deepEqual(overview.groups.blocked.map((i) => [i.taskId, i.detail]), [
    ["t2", "Waiting for your answer"],
    ["t3", "Model refused the request"],
    ["t5", "Review asked for changes"],
  ]);
  assert.deepEqual(overview.groups["pr-review"].map((i) => [i.taskId, i.detail]), [["t4", "PR #12 · Review pending"]], "t6's PR has changes requested (the agent's turn), t1 needs approval first");
  assert.equal(summarizeProjectOverview(overview), "1 waiting on approval, 3 blocked, 1 with a PR to review");
  assert.deepEqual(overview.items.map((i) => i.taskId), ["t1", "t2", "t3", "t5", "t4"], "approvals first, then blocked, then PRs");
});

test("row 1837: a remote project with the same path is another project", () => {
  const overview = buildProjectOverview({
    leadTaskId: LEAD,
    workspacePath: "/work/app",
    tasks: [
      task("a", { pendingInteraction: { interactionId: "i", kind: "permission" } }),
      { ...task("b", { pendingInteraction: { interactionId: "j", kind: "permission" } }), workspaceIdentity: "ssh:alpha:/work/app" },
    ],
    watches: [],
  });
  assert.deepEqual(overview.items.map((i) => i.taskId), ["a"]);
});

test("row 1837: a finished PR and a draft-free merged PR are not 'to review'", () => {
  const overview = buildProjectOverview({ leadTaskId: LEAD, ...WS, tasks: [task("m"), task("c")], watches: [watch("m", { state: "merged" }), watch("c", { state: "closed" })] });
  assert.deepEqual(overview.items, []);
  assert.equal(overview.workerCount, 2);
});

test("row 1837: the project's notification replaces the worker thread's", () => {
  const tasks = [
    task("t1", { pendingInteraction: { interactionId: "i1", kind: "permission", toolName: "Bash" } }),
    task("t2", { pendingInteraction: { interactionId: "i2", kind: "permission" } }),
    task("t3", { status: "error", lastError: { message: "boom" } }),
  ];
  const overview = buildProjectOverview({ leadTaskId: LEAD, ...WS, tasks, watches: [] });
  const context = {
    leadOf: (taskId: string) => (tasks.some((t) => t.taskId === taskId) ? { taskId: LEAD, title: "Ship the release" } : undefined),
    overviewOf: () => overview,
  };
  const perThread: TaskNotificationPayload = { taskId: "t1", status: "permission_request", requestId: "req-1", title: "Approval needed", body: "Thread t1 wants to run Bash" };
  const merged = coalesceWorkerNotification(perThread, context);
  assert.equal(merged.taskId, LEAD, "clicking it opens the lead, where the Overview is");
  assert.equal(merged.status, "permission_request", "an approval stays an approval request");
  assert.equal(merged.title, "Ship the release: 3 threads need you");
  assert.equal(merged.body, "2 waiting on approval, 1 blocked");
  assert.match(merged.requestId ?? "", /^project:lead-1:/u);
  // The second thread's notification is the same project notification, so the center records it once.
  const second = coalesceWorkerNotification({ ...perThread, taskId: "t2", requestId: "req-2" }, context);
  assert.equal(second.requestId, merged.requestId);
  assert.equal(second.title, merged.title);
  // A task that is not a worker keeps its own notification.
  const ordinary: TaskNotificationPayload = { taskId: "solo", status: "completed", title: "Task finished", body: "Solo" };
  assert.equal(coalesceWorkerNotification(ordinary, context), ordinary);
});

test("row 1837: the Overview panel lists each group with Open, and says when no thread needs you", { timeout: 60_000 }, async () => {
  const { ProjectOverviewPanel } = await import("../src/project-overview/ProjectOverviewDock.tsx");
  await withDom(async (dom, render, container) => {
    const overview = buildProjectOverview({
      leadTaskId: LEAD,
      ...WS,
      tasks: [task("t1", { pendingInteraction: { interactionId: "i1", kind: "permission", toolName: "Bash" } }), task("t3", { status: "error", lastError: { message: "boom" } }), task("t4")],
      watches: [watch("t4")],
    });
    const opened: string[] = [];
    await render(createElement(ProjectOverviewPanel, { overview, onOpenTask: (target: { taskId: string }) => opened.push(target.taskId) }));
    assert.equal(container.querySelector("[data-testid='project-overview-summary']")?.textContent, "1 waiting on approval, 1 blocked, 1 with a PR to review");
    assert.deepEqual([...container.querySelectorAll("[data-testid='project-overview-group']")].map((g) => g.getAttribute("data-reason")), ["approval", "blocked", "pr-review"]);
    const items = [...container.querySelectorAll("[data-testid='project-overview-item']")];
    assert.deepEqual(items.map((i) => i.getAttribute("data-task-id")), ["t1", "t3", "t4"]);
    await click(dom, items[1]!.querySelector("[data-testid='project-overview-open']")!);
    assert.deepEqual(opened, ["t3"]);
    await render(createElement(ProjectOverviewPanel, { overview: buildProjectOverview({ leadTaskId: LEAD, ...WS, tasks: [task("t8")], watches: [] }), onOpenTask: () => undefined }));
    assert.match(container.querySelector("[data-testid='project-overview-summary']")?.textContent ?? "", /1 thread, none need you/u);
    assert.equal(container.querySelectorAll("[data-testid='project-overview-group']").length, 0);
    await render(createElement(ProjectOverviewPanel, { overview: buildProjectOverview({ leadTaskId: LEAD, ...WS, tasks: [], watches: [] }), onOpenTask: () => undefined }));
    assert.equal(container.querySelector("[data-testid='project-overview']"), null, "no worker threads, no Overview");
  });
});
