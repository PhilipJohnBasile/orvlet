// Synthetic mounted UI coverage only; no Electron, model, scheduler or network is started.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/automationRunNowDirty.row3242.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { Event } from "@orvlet/rpc";
import type { IServiceAccessor, ModelSelectionView } from "@orvlet/services";
import {
  PULL_REQUEST_REVIEW_PROMPT,
  TID_AUTOMATION_FORM_PROMPT,
  TID_AUTOMATION_FORM_SUBMIT,
  TID_AUTOMATION_RUN_NOW,
  type IPlatformService,
  type ModelSelection,
  type OrvletAutomation,
  type OrvletAutomationEventTrigger,
} from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TabStoreProvider, useTabStoreApi } from "../src/store/TabStoreProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import {
  AutomationEditView,
  type AutomationEditSubmit,
} from "../src/settings/AutomationEditView.js";

const selection: ModelSelection = {
  providerId: "row3242-local",
  modelId: "fixture-model",
  options: { reasoningLevel: "high" },
};

// Answer only the public model-selection read boundary. The actual editor owns its draft,
// touched-field baselines, validity checks, template callback and save/run decision.
function modelView(input: ModelSelection | null): ModelSelectionView {
  return {
    revision: 1,
    providers: [{
      providerId: selection.providerId,
      providerName: "Fixture local provider",
      config: { api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:1234/v1" } },
      models: [{
        modelId: selection.modelId,
        config: {
          enabled: true,
          properties: { contextWindow: 8192, inputFormat: { supportsImage: false } },
          optionSpecs: { reasoningLevel: { values: ["high"], map: "{}" } },
        },
      }],
    }],
    preferredSelection: selection,
    effectiveSelection: input ?? selection,
  } as ModelSelectionView;
}

function existing(eventTrigger?: OrvletAutomationEventTrigger): OrvletAutomation {
  return {
    automationId: "row3242-automation",
    title: "Review local project",
    prompt: "Inspect the existing local changes.",
    cronExpr: eventTrigger ? "" : "0 9 * * *",
    ...(eventTrigger ? { eventTrigger } : {}),
    modelSelection: selection,
    mode: "build",
    workspacePath: "/row3242-fixture",
    workspaceKey: "/row3242-fixture",
    locationKind: "local",
    recurring: true,
    enabled: true,
    lifecycleStatus: "active",
    dispatchStatus: "idle",
    dispatchAttempts: 0,
    runCount: 0,
    createdAt: 1,
    updatedAt: 1,
  };
}

function OpenScheduleProject() {
  const tabs = useTabStoreApi();
  useLayoutEffect(() => { tabs.getState().addTab("/row3242-fixture"); }, [tabs]);
  return null;
}

async function mount(editing: OrvletAutomation | null, saveResult: Promise<boolean> = Promise.resolve(true)) {
  const submissions: AutomationEditSubmit[] = [];
  const order: string[] = [];
  const runs: OrvletAutomation[] = [];
  const services = {
    modelSelectionService: {
      onDidChange: Event.None,
      getView: async (input?: { selection: ModelSelection | null }) => modelView(input?.selection ?? null),
    },
  } as unknown as IServiceAccessor;
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  const unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  try {
    await act(async () => {
      root.render(
        <PlatformProvider platform={{} as IPlatformService}>
          <ServiceProvider services={services}>
            <OrvletIntlProvider>
              <TabStoreProvider><TooltipProvider>
                {!editing ? <OpenScheduleProject /> : null}
                <AutomationEditView
                  editing={editing}
                  initialDraft={editing ? null : { title: "Structured report", cronExpr: "0 9 * * *", prompt: "Count the changes." }}
                  defaultWorkspacePath={editing?.workspacePath ?? "/row3242-fixture"}
                  saving={false}
                  onBack={() => order.push("back")}
                  onSubmit={async (params) => {
                    submissions.push(params);
                    order.push("save-start");
                    const result = await saveResult;
                    order.push("save-finish");
                    return result;
                  }}
                  onRunNow={(automation) => { runs.push(automation); order.push("run"); }}
                />
              </TooltipProvider></TabStoreProvider>
            </OrvletIntlProvider>
          </ServiceProvider>
        </PlatformProvider>,
      );
    });
    return { container, submissions, runs, order, unmount };
  } catch (error) {
    await unmount();
    throw error;
  }
}

function button(container: HTMLElement, id: string): HTMLButtonElement {
  const target = container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
  assert.ok(target, `production button ${id} is mounted`);
  assert.equal(target.disabled, false, `${id} is ready for this valid persisted definition`);
  return target;
}

test("row3242: unchanged valid Run now runs without submitting a definition", async () => {
  const editing = existing();
  const view = await mount(editing);
  try {
    await act(async () => button(view.container, TID_AUTOMATION_RUN_NOW).click());
    assert.deepEqual(view.submissions, []);
    assert.deepEqual(view.runs, [editing]);
    assert.deepEqual(view.order, ["run"]);
  } finally { await view.unmount(); }
});

const templateTriggers: OrvletAutomationEventTrigger[] = [
  { kind: "pull-request-opened", pollSeconds: 60, includeUpdates: true, includeDrafts: false },
  {
    kind: "github-pull-request-webhook",
    repository: "fixture/project",
    secretId: "32423242-3242-4242-8242-324232423242",
    includeUpdates: true,
    includeDrafts: false,
  },
];

for (const trigger of templateTriggers) {
  test(`row3242: ${trigger.kind} template is saved before Run now`, async () => {
    let finishSave!: (ok: boolean) => void;
    const saved = new Promise<boolean>((resolve) => { finishSave = resolve; });
    const editing = existing(trigger);
    const view = await mount(editing, saved);
    try {
      const template = [...view.container.querySelectorAll<HTMLButtonElement>("button")]
        .find((entry) => entry.textContent?.trim() === "Use the code and security review prompt");
      assert.ok(template, "actual event-trigger template button is mounted");
      await act(async () => template.click());
      const prompt = view.container.querySelector<HTMLTextAreaElement>(`[data-testid="${TID_AUTOMATION_FORM_PROMPT}"]`);
      assert.equal(prompt?.value, PULL_REQUEST_REVIEW_PROMPT);
      await act(async () => button(view.container, TID_AUTOMATION_RUN_NOW).click());
      assert.equal(view.submissions.length, 1, "template changes must reach onSubmit, even without typing");
      assert.equal(view.submissions[0]!.input.prompt, PULL_REQUEST_REVIEW_PROMPT.trim());
      assert.deepEqual(view.submissions[0]!.input.eventTrigger, trigger);
      assert.equal(view.submissions[0]!.workspacePath, editing.workspacePath);
      assert.deepEqual(view.order, ["save-start"], "run waits for save to resolve");
      assert.deepEqual(view.runs, []);
      await act(async () => finishSave(true));
      assert.deepEqual(view.order, ["save-start", "save-finish", "run"]);
      assert.deepEqual(view.runs, [editing]);
    } finally { finishSave(false); await view.unmount(); }
  });
}

test("row3242: explicit Save still submits an unchanged valid definition", async () => {
  const view = await mount(existing());
  try {
    await act(async () => button(view.container, TID_AUTOMATION_FORM_SUBMIT).click());
    assert.equal(view.submissions.length, 1);
    assert.deepEqual(view.order, ["save-start", "save-finish", "back"]);
    assert.deepEqual(view.runs, []);
  } finally { await view.unmount(); }
});

test("row3242: typing a prompt still saves before Run now", async () => {
  const view = await mount(existing());
  try {
    const prompt = view.container.querySelector<HTMLTextAreaElement>(`[data-testid="${TID_AUTOMATION_FORM_PROMPT}"]`);
    assert.ok(prompt);
    await act(async () => {
      // Native setter bypasses React's value tracker, as an actual user input does.
      const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(prompt, "Review the edited local changes.");
      prompt.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await act(async () => button(view.container, TID_AUTOMATION_RUN_NOW).click());
    assert.equal(view.submissions.length, 1);
    assert.equal(view.submissions[0]!.input.prompt, "Review the edited local changes.");
    assert.deepEqual(view.order, ["save-start", "save-finish", "run"]);
  } finally { await view.unmount(); }
});

test("choosing the PR-opened trigger seeds only a blank prompt", async () => {
  for (const prompt of ["", "Keep my instructions"]) {
    const view = await mount({ ...existing(), prompt });
    try {
      const trigger = view.container.querySelector<HTMLElement>('[data-testid="automation-trigger-select"]')!;
      await act(async () => trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
      const item = document.querySelector<HTMLElement>('[data-testid="automation-trigger-pull-request-opened"]')!;
      await act(async () => item.click());
      assert.equal(view.container.querySelector<HTMLTextAreaElement>(`[data-testid="${TID_AUTOMATION_FORM_PROMPT}"]`)!.value, prompt || PULL_REQUEST_REVIEW_PROMPT);
    } finally { await view.unmount(); }
  }
});

test("output schema validates, persists edits on Run now, and clears with null", async () => {
  const savedSchema = { type: "object", required: ["count"] };
  const newSchema = { type: "object", properties: { count: { type: "integer" } }, additionalProperties: false };
  const view = await mount({ ...existing(), outputSchema: savedSchema });
  try {
    const textarea = view.container.querySelector<HTMLTextAreaElement>('[data-testid="automation-output-schema-input"]');
    assert.ok(textarea);
    assert.deepEqual(JSON.parse(textarea.value), savedSchema);
    await act(async () => button(view.container, TID_AUTOMATION_RUN_NOW).click());
    assert.equal(view.submissions.length, 0, "unchanged schema does not cause a definition write");

    async function change(text: string) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, text);
        textarea!.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
      });
    }
    for (const [invalid, error] of [
      ["{", /Invalid JSON/u],
      ["true", /JSON object/u],
      ['{"type":"invalid"}', /valid JSON Schema/u],
      [JSON.stringify({ description: "é".repeat(16_384) }), /32 KB/u],
    ] as const) {
      await change(invalid);
      assert.match(view.container.querySelector('[role="alert"]')?.textContent ?? "", error);
      assert.equal(view.container.querySelector<HTMLButtonElement>(`[data-testid="${TID_AUTOMATION_FORM_SUBMIT}"]`)?.disabled, true);
      assert.equal(view.container.querySelector<HTMLButtonElement>(`[data-testid="${TID_AUTOMATION_RUN_NOW}"]`)?.disabled, true);
      assert.equal(view.submissions.length, 0);
    }
    await change(JSON.stringify(newSchema));
    await act(async () => button(view.container, TID_AUTOMATION_RUN_NOW).click());
    assert.deepEqual(view.submissions[0]?.input.outputSchema, newSchema);
    assert.deepEqual(view.order.slice(-3), ["save-start", "save-finish", "run"]);

    await change("");
    await act(async () => button(view.container, TID_AUTOMATION_FORM_SUBMIT).click());
    assert.equal(view.submissions[1]?.input.outputSchema, null);
  } finally {
    await view.unmount();
  }
});

test("creating a schedule submits the authored output schema", async () => {
  const view = await mount(null);
  try {
    const input = view.container.querySelector<HTMLTextAreaElement>('[data-testid="automation-output-schema-input"]');
    assert.ok(input);
    assert.equal(input.value, "");
    const schema = { type: "object", properties: { count: { type: "integer" } }, required: ["count"] };
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, JSON.stringify(schema));
      input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await act(async () => button(view.container, TID_AUTOMATION_FORM_SUBMIT).click());
    assert.deepEqual(view.submissions[0]?.input.outputSchema, schema);
    assert.equal(view.submissions[0]?.workspacePath, "/row3242-fixture");
  } finally {
    await view.unmount();
  }
});
