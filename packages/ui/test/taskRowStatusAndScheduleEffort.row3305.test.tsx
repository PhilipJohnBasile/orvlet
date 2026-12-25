import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { Event } from "@orvlet/rpc";
import type { IServiceAccessor, ModelSelectionView } from "@orvlet/services";
import {
  TID_AUTOMATION_FORM_SUBMIT,
  TID_CHAT_THOUGHT_LEVEL_SELECT_ITEM,
  TID_CHAT_THOUGHT_LEVEL_SELECT_TRIGGER,
  testId,
  type IPlatformService,
  type ModelSelection,
  type OrvletAutomation,
} from "@orvlet/shared";
import { AutomationRepo } from "../../services/src/automation-scheduler.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { AutomationEditView, type AutomationEditSubmit } from "../src/settings/AutomationEditView.js";
import { TaskRowStatusLabel, taskRowStartupLabel, taskRowSubagentWaitLabel } from "../src/sidebar-tasks/TaskRowStatusLabel.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";

const selection: ModelSelection = {
  providerId: "fixture-provider",
  modelId: "fixture-model",
  options: { reasoningLevel: "low" },
};

test("only the thread's prewarming phase is rendered as session startup", () => {
  for (const phase of ["draft", "running", "completedSuccess", "completedInterrupted", "error", undefined] as const) {
    assert.equal(taskRowStartupLabel(phase), undefined);
  }
  const label = taskRowStartupLabel("prewarming");
  assert.equal(label, "Starting session");
  const markup = renderToStaticMarkup(
    <TaskRowStatusLabel statusKey='["remote-session","remote:fixture:/project","thread"]' kind="working" label={label!} showElapsed={false} />,
  );
  assert.match(markup, /data-task-status="working"/);
  assert.match(markup, /Starting session/);
});

test("renders provider brand and startup phase during prewarming, falling back cleanly when absent", () => {
  const withDetail = taskRowStartupLabel("prewarming", "Authenticating with provider...");
  assert.equal(withDetail, "Authenticating with provider...");
  const markupWithDetail = renderToStaticMarkup(
    <TaskRowStatusLabel
      statusKey='["remote-session","remote:fixture:/project","thread"]'
      kind="working"
      label={withDetail!}
      providerBrand="Claude Code"
      showElapsed={false}
    />,
  );
  assert.match(markupWithDetail, /data-task-status="working"/);
  assert.match(markupWithDetail, /Claude Code/);
  assert.match(markupWithDetail, /data-provider-brand="Claude Code"/);
  assert.match(markupWithDetail, /Authenticating with provider\.\.\./);

  const fallback = taskRowStartupLabel("prewarming");
  assert.equal(fallback, "Starting session");
  const markupFallback = renderToStaticMarkup(
    <TaskRowStatusLabel
      statusKey='["remote-session","remote:fixture:/project","thread"]'
      kind="working"
      label={fallback!}
      providerBrand="OpenCode"
      showElapsed={false}
    />,
  );
  assert.match(markupFallback, /OpenCode/);
  assert.match(markupFallback, /Starting session/);
});

test("parkedOnSubagents stops showing 'Thinking' and shows 'Waiting on subagents'", () => {
  assert.equal(taskRowSubagentWaitLabel(true), "Waiting on subagents");
  assert.equal(taskRowSubagentWaitLabel(true, 0), "Waiting on subagents");
  assert.equal(taskRowSubagentWaitLabel(true, 2), "Waiting on 2 subagents");
  assert.equal(taskRowSubagentWaitLabel(false), undefined);
  assert.equal(taskRowSubagentWaitLabel(undefined), undefined);

  // When parkedOnSubagents is true, TaskRowStatusLabel replaces "Thinking" with "Waiting on subagents"
  const markupUncounted = renderToStaticMarkup(
    <TaskRowStatusLabel
      statusKey='["remote-session","remote:fixture:/project","thread"]'
      kind="working"
      label="Thinking"
      parkedOnSubagents={true}
      showElapsed={false}
    />,
  );
  assert.match(markupUncounted, /data-task-status="working"/);
  assert.doesNotMatch(markupUncounted, /Thinking/);
  assert.match(markupUncounted, /Waiting on subagents/);

  // When activeSubagentCount > 0, TaskRowStatusLabel replaces "Thinking" with "Waiting on 2 subagents"
  const markupCounted = renderToStaticMarkup(
    <TaskRowStatusLabel
      statusKey='["remote-session","remote:fixture:/project","thread"]'
      kind="working"
      label="Thinking"
      parkedOnSubagents={true}
      activeSubagentCount={2}
      showElapsed={false}
    />,
  );
  assert.match(markupCounted, /data-task-status="working"/);
  assert.doesNotMatch(markupCounted, /Thinking/);
  assert.match(markupCounted, /Waiting on 2 subagents/);

  // When parkedOnSubagents is false or absent, "Thinking" is kept as the label
  const markupThinking = renderToStaticMarkup(
    <TaskRowStatusLabel
      statusKey='["remote-session","remote:fixture:/project","thread"]'
      kind="working"
      label="Thinking"
      showElapsed={false}
    />,
  );
  assert.match(markupThinking, /Thinking/);
  assert.doesNotMatch(markupThinking, /Waiting on subagents/);
});

test("the scheduled editor saves a selected effort in the production model selection", async (t) => {
  const editing: OrvletAutomation = {
    automationId: "row3305",
    title: "Check project",
    cronExpr: "0 9 * * *",
    prompt: "Summarize the open issues.",
    workspaceKey: "/fixture-project",
    workspacePath: "/fixture-project",
    locationKind: "local",
    modelSelection: selection,
    reasoningEffort: "low",
    recurring: true,
    enabled: true,
    lifecycleStatus: "active",
    dispatchStatus: "idle",
    dispatchAttempts: 0,
    runCount: 0,
    createdAt: 1,
    updatedAt: 1,
  };
  const services = {
    orvletAgentService: {
      getProjectPermissionRules: async () => ({ rules: { allow: [], deny: [], ask: [] }, digest: "fixture" }),
    },
    modelSelectionService: {
      onDidChange: Event.None,
      getView: async (input?: { selection: ModelSelection | null }) => ({
        revision: 1,
        providers: [{
          providerId: selection.providerId,
          providerName: "Fixture provider",
          config: { api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:1234/v1" } },
          models: [{
            modelId: selection.modelId,
            config: {
              enabled: true,
              properties: { contextWindow: 8192, inputFormat: { supportsImage: false } },
              optionSpecs: { reasoningLevel: { values: ["low", "high"], map: "{}" } },
            },
          }],
        }],
        preferredSelection: selection,
        effectiveSelection: input?.selection ?? selection,
      } as ModelSelectionView),
    },
  } as unknown as IServiceAccessor;
  const submissions: AutomationEditSubmit[] = [];
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  await act(async () => root.render(
    <PlatformProvider platform={{} as IPlatformService}>
      <ServiceProvider services={services}>
        <OrvletIntlProvider>
          <TabStoreProvider>
            <TooltipProvider>
              <AutomationEditView editing={editing} defaultWorkspacePath={editing.workspacePath} saving={false}
                onBack={() => {}} onSubmit={async (value) => { submissions.push(value); return true; }} />
            </TooltipProvider>
          </TabStoreProvider>
        </OrvletIntlProvider>
      </ServiceProvider>
    </PlatformProvider>,
  ));
  const trigger = container.querySelector<HTMLElement>(`[data-testid="${TID_CHAT_THOUGHT_LEVEL_SELECT_TRIGGER}"]`);
  assert.ok(trigger);
  assert.match(trigger.getAttribute("aria-label") ?? "", /low/i);
  await act(async () => trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  const higherEffort = document.querySelector<HTMLElement>(`[data-testid="${testId(TID_CHAT_THOUGHT_LEVEL_SELECT_ITEM, "high")}"]`);
  assert.ok(higherEffort);
  await act(async () => higherEffort.click());
  const save = container.querySelector<HTMLButtonElement>(`[data-testid="${TID_AUTOMATION_FORM_SUBMIT}"]`);
  assert.equal(save?.disabled, false);
  await act(async () => save!.click());
  assert.equal(submissions.length, 1);
  assert.deepEqual(submissions[0]?.input.modelSelection, { ...selection, options: { reasoningLevel: "high" } });
});

test("automation effort survives restart and an already claimed run keeps its original effort", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3305-"));
  const dbPath = join(dir, "tasks.sqlite");
  let repo = new AutomationRepo(dbPath);
  t.after(async () => { repo.close(); await rm(dir, { recursive: true, force: true }); });
  const fields = { title: "Fixture", cronExpr: "0 9 * * *", prompt: "Review", workspacePath: dir, recurring: true };
  const legacy = await repo.create(fields, { nextRunAt: null });
  const legacyModel = await repo.create({
    ...fields, modelSelection: { providerId: selection.providerId, modelId: selection.modelId },
  }, { nextRunAt: null });
  await assert.rejects(repo.create({
    ...fields, modelSelection: { ...selection, options: { reasoningLevel: " " } },
  }, { nextRunAt: null }));
  const automation = await repo.create({ ...fields, modelSelection: selection }, { nextRunAt: null });
  repo.close();
  repo = new AutomationRepo(dbPath);
  assert.equal((await repo.get(legacy.automationId))?.reasoningEffort, undefined);
  assert.equal((await repo.get(legacyModel.automationId))?.reasoningEffort, undefined);
  assert.equal((await repo.get(automation.automationId))?.reasoningEffort, "low");
  const selectedForDispatch = await repo.getModelSelectionForDispatch(automation.automationId, automation.workspaceKey);
  const scheduledAt = Date.now();
  const runId = `${automation.automationId}:${scheduledAt}`;
  await repo.upsertRunClaimed({ runId, automationId: automation.automationId, workspaceKey: automation.workspaceKey, scheduledAt, trigger: "schedule", modelSelection: selectedForDispatch });
  const higherEffort = { ...selection, options: { reasoningLevel: "high" } };
  assert.deepEqual(await repo.fixRunModelSelection(runId, higherEffort), selection);
  assert.equal((await repo.getRun(runId))?.reasoningEffort, "low");
});
