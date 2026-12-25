// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/automationScheduleDetails.test.tsx
// Scheduled task details (ledger rows 1781, 1905, 1908, 1911; specs/scheduled-tasks.md): the pure
// model (recurrence rule drafts and previews, skip reasons, per-project lines, history counts) and the
// real components rendered in jsdom (recurrence rule field, projects field, saved approvals, history).
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import {
  AUTOMATION_MAX_PROJECTS,
  automationProjectKey,
  type OrvletAutomationRun,
  type OrvletProjectPermissionRules,
} from "@orvlet/shared";
import {
  automationRRuleDraftState,
  buildRunHistoryView,
  runProjectLines,
  scheduleKindOf,
  skippedRunReasonLabel,
} from "../src/settings/automationScheduleModel.ts";
import { describeAutomationCardSchedule } from "../src/settings/automationCardSchedule.ts";
import { automationTriggerDraftOf, isEventTriggerChoice, parseAutomationTriggerDraft } from "../src/settings/AutomationTriggerFields.tsx";
import { toggleExtraProject } from "../src/settings/AutomationProjectsField.tsx";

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


const NOW = new Date(2026, 9, 24, 12, 0, 0).getTime();

function run(overrides: Partial<OrvletAutomationRun>): OrvletAutomationRun {
  return {
    runId: "automation-x:1",
    automationId: "automation-x",
    workspaceKey: "/p",
    trigger: "schedule",
    dispatchStatus: "dispatched",
    attempts: 1,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

// ---- Row 1905: the recurrence rule ----

test("row 1905: a valid rule shows the next five run times the scheduler will use", () => {
  const state = automationRRuleDraftState("DTSTART:20261024T090000\nRRULE:FREQ=WEEKLY;BYDAY=MO,WE;BYHOUR=9", NOW);
  assert.equal(state.problem, null);
  assert.match(state.normalized ?? "", /RRULE:FREQ=WEEKLY;BYDAY=MO,WE;BYHOUR=9$/u);
  assert.equal(state.preview.length, 5);
  assert.deepEqual(
    state.preview.map((ms) => `${new Date(ms).getMonth() + 1}/${new Date(ms).getDate()} ${new Date(ms).getHours()}:00`),
    ["10/26 9:00", "10/28 9:00", "11/2 9:00", "11/4 9:00", "11/9 9:00"],
  );
});

test("row 1905: invalid, unsupported and finished rules explain themselves and block saving", () => {
  assert.match(automationRRuleDraftState("", NOW).problem ?? "", /Enter a recurrence rule/u);
  assert.match(automationRRuleDraftState("FREQ=SECONDLY", NOW).problem ?? "", /SECONDLY is not supported/u);
  assert.match(automationRRuleDraftState("DTSTART:20200101T090000\nRRULE:FREQ=DAILY;COUNT=2", NOW).problem ?? "", /no upcoming run/u);
  assert.equal(automationRRuleDraftState("FREQ=SECONDLY", NOW).normalized, null);
});

test("row 1905 / 1781: the trigger choices round-trip a rule and Run now only without becoming event triggers", () => {
  const rule = automationTriggerDraftOf(undefined, { rrule: "DTSTART:20261024T090000\nRRULE:FREQ=DAILY" });
  assert.equal(rule.kind, "rrule");
  assert.equal(rule.rrule, "DTSTART:20261024T090000\nRRULE:FREQ=DAILY");
  assert.equal(isEventTriggerChoice(rule.kind), false);
  assert.deepEqual(parseAutomationTriggerDraft(rule), { trigger: null, problem: null });
  const manual = automationTriggerDraftOf(undefined, { manualOnly: true });
  assert.equal(manual.kind, "manual");
  assert.equal(isEventTriggerChoice(manual.kind), false);
  assert.deepEqual(parseAutomationTriggerDraft(manual), { trigger: null, problem: null });
  assert.equal(automationTriggerDraftOf(undefined).kind, "schedule");
  assert.equal(isEventTriggerChoice("webhook"), true);
  assert.equal(scheduleKindOf({ rrule: "x" }), "rrule");
  assert.equal(scheduleKindOf({ manualOnly: true }), "manual");
  assert.equal(scheduleKindOf({}), "schedule");
  const intl = { formatMessage: ({ id }: { id: string }) => id };
  assert.equal(describeAutomationCardSchedule({ cronExpr: "", manualOnly: true }, intl), "Run now only");
  assert.equal(describeAutomationCardSchedule({ cronExpr: "", rrule: "DTSTART:20261024T090000\nRRULE:FREQ=DAILY;BYHOUR=9" }, intl), "Rule: FREQ=DAILY;BYHOUR=9");
});

// ---- Row 1781: skipped runs ----

test("row 1781: skipped runs say why: asleep, previous run still going, concurrency limit", () => {
  assert.equal(skippedRunReasonLabel(run({ dispatchStatus: "dispatched" })), null);
  assert.equal(skippedRunReasonLabel(run({ dispatchStatus: "skipped", skipKind: "previous-run-going", error: "Skipped: the previous run is still going" })), "Skipped: the previous run is still going");
  assert.match(skippedRunReasonLabel(run({ dispatchStatus: "skipped", skipKind: "concurrency-limit" })) ?? "", /too many scheduled runs/u);
  assert.match(skippedRunReasonLabel(run({ dispatchStatus: "skipped", skipKind: "asleep" })) ?? "", /asleep/u);
  assert.match(skippedRunReasonLabel(run({ dispatchStatus: "skipped" })) ?? "", /asleep/u, "a run skipped before kinds existed reads as asleep");
});

// ---- Row 1908: projects ----

test("row 1908: a run lists one result line per project, each opening its own session", () => {
  const lines = runProjectLines(
    run({
      projects: [
        { projectKey: "/work/api", workspacePath: "/work/api", sessionId: "s1", outcome: "succeeded", updatedAt: 1 },
        { projectKey: "ssh:alpha:/srv/web", workspacePath: "/srv/web", workspaceIdentity: "ssh:alpha:/srv/web", sessionId: "s2", outcome: "failed", error: "Tests failed", updatedAt: 1 },
        { projectKey: "/work/docs", workspacePath: "/work/docs", outcome: "failed_to_dispatch", error: "not connected", updatedAt: 1 },
      ],
    }),
  );
  assert.deepEqual(lines.map((l) => [l.label, l.kind, l.sessionId]), [
    ["api", "succeeded", "s1"],
    ["web (remote)", "failed", "s2"],
    ["docs", "not-started", undefined],
  ]);
  assert.equal(lines[1]?.workspaceIdentity, "ssh:alpha:/srv/web");
  assert.deepEqual(runProjectLines(run({})), []);
});

test("row 1908: toggling projects keeps identities apart, de-duplicates and stops at the limit", () => {
  const a = { workspacePath: "/same" };
  const b = { workspacePath: "/same", workspaceIdentity: "ssh:alpha:/same" };
  let selected = toggleExtraProject([], a, true);
  selected = toggleExtraProject(selected, b, true);
  assert.deepEqual(selected.map(automationProjectKey), ["/same", "ssh:alpha:/same"], "a path alone is not a remote identity");
  assert.deepEqual(toggleExtraProject(selected, a, true).length, 2, "no duplicate");
  assert.deepEqual(toggleExtraProject(selected, a, false).map(automationProjectKey), ["ssh:alpha:/same"]);
  let full: { workspacePath: string }[] = [];
  for (let i = 0; i < AUTOMATION_MAX_PROJECTS + 3; i += 1) full = toggleExtraProject(full, { workspacePath: `/p${i}` }, true);
  assert.equal(full.length + 1, AUTOMATION_MAX_PROJECTS, "the task's own project counts toward the limit");
});

// ---- Row 1911: bulk history actions ----

test("row 1911: history counts unread and archivable runs; archived runs are hidden until shown", () => {
  const runs = [
    run({ runId: "a", dispatchStatus: "dispatched", outcome: "succeeded" }),
    run({ runId: "b", dispatchStatus: "dispatched", outcome: "failed", readAt: 5 }),
    run({ runId: "c", dispatchStatus: "dispatched", outcome: "running" }),
    run({ runId: "d", dispatchStatus: "skipped" }),
    run({ runId: "e", dispatchStatus: "dispatched", outcome: "succeeded", readAt: 5, archivedAt: 6 }),
  ];
  const view = buildRunHistoryView(runs, false);
  assert.deepEqual(view.visible.map((r) => r.runId), ["a", "b", "c", "d"]);
  assert.equal(view.unread, 2, "a (succeeded, unread) and d (skipped, unread); the running run is not unread");
  assert.equal(view.eligibleToArchive, 3, "a, b, d; not the running run");
  assert.equal(view.archived, 1);
  assert.deepEqual(buildRunHistoryView(runs, true).visible.map((r) => r.runId), ["a", "b", "c", "d", "e"]);
});

// ---- Components in jsdom ----

test("the recurrence rule field validates as you type and previews the next runs", { timeout: 60_000 }, async () => {
  const { AutomationRRuleFields } = await import("../src/settings/AutomationRRuleFields.tsx");
  await withDom(async (dom, render, container) => {
    let value = "";
    const draw = () => render(createElement(AutomationRRuleFields, { value, fieldClassName: "f", onChange: (next: string) => (value = next), now: NOW }));
    await draw();
    assert.equal(container.querySelector("[data-testid='automation-rrule-problem']"), null, "no error before the first keystroke");
    value = "FREQ=SECONDLY";
    await draw();
    assert.match(container.querySelector("[data-testid='automation-rrule-problem']")?.textContent ?? "", /SECONDLY is not supported/u);
    value = "DTSTART:20261024T090000\nRRULE:FREQ=DAILY;BYHOUR=9";
    await draw();
    assert.equal(container.querySelector("[data-testid='automation-rrule-problem']"), null);
    const runs = [...container.querySelectorAll("[data-testid='automation-rrule-preview-run']")];
    assert.equal(runs.length, 5);
    assert.deepEqual(
      runs.map((el) => Number(el.getAttribute("data-run-at"))),
      automationRRuleDraftState(value, NOW).preview,
      "the list shows exactly the times the scheduler will use",
    );
    // An example button fills the field.
    const example = container.querySelector("[data-testid='automation-rrule-examples'] button") as HTMLButtonElement;
    await click(dom, example);
    assert.match(value, /FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR/u);
  });
});

test("the projects field lists other projects, checks them and says why it is unavailable", { timeout: 60_000 }, async () => {
  const { AutomationProjectsField } = await import("../src/settings/AutomationProjectsField.tsx");
  await withDom(async (_dom, render, container) => {
    const choices = [
      { workspacePath: "/work/api", label: "api" },
      { workspacePath: "/work/web", label: "web" },
    ];
    await render(createElement(AutomationProjectsField, { fieldClassName: "f", primaryLabel: "app", choices, selected: [{ workspacePath: "/work/api" }], onChange: () => undefined }));
    const options = [...container.querySelectorAll("[data-testid='automation-project-option']")];
    assert.deepEqual(options.map((el) => [el.getAttribute("data-project-key"), el.getAttribute("data-state")]), [
      ["/work/api", "checked"],
      ["/work/web", "unchecked"],
    ]);
    assert.match(container.textContent ?? "", /Runs in app and 1 more project/u);
    await render(createElement(AutomationProjectsField, { fieldClassName: "f", primaryLabel: "app", choices, selected: [], disabledReason: "A task that runs on a runner cannot run in several projects.", onChange: () => undefined }));
    assert.match(container.querySelector("[data-testid='automation-projects-disabled']")?.textContent ?? "", /runner/u);
  });
});

test("saved approvals list the project's allow rules and Revoke removes exactly one", { timeout: 60_000 }, async () => {
  const { AutomationSavedApprovalsList } = await import("../src/settings/AutomationSavedApprovals.tsx");
  const { removePermissionRule } = await import("../src/settings/permissionRulesModel.ts");
  await withDom(async (dom, render, container) => {
    const rules: OrvletProjectPermissionRules = {
      deny: [],
      ask: [],
      allow: [{ toolName: "Bash", ruleContent: "npm:*" }, { toolName: "Edit" }],
    };
    let revoked: number | null = null;
    await render(createElement(AutomationSavedApprovalsList, { rules, busy: false, error: null, onRevoke: (index: number) => (revoked = index) }));
    const rows = [...container.querySelectorAll("[data-testid='automation-saved-approval']")];
    assert.equal(rows.length, 2);
    assert.match(rows[0]?.textContent ?? "", /Bash\(npm:\*\)/u);
    await click(dom, rows[1]!.querySelector("[data-testid='automation-saved-approval-revoke']")!);
    assert.equal(revoked, 1);
    assert.deepEqual(removePermissionRule(rules, "allow", 1).allow, [{ toolName: "Bash", ruleContent: "npm:*" }]);
    await render(createElement(AutomationSavedApprovalsList, { rules: { deny: [], ask: [], allow: [] }, busy: false, error: null, onRevoke: () => undefined }));
    assert.ok(container.querySelector("[data-testid='automation-saved-approvals-empty']"));
  });
});
