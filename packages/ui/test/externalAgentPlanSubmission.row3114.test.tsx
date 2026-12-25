import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { externalAgentSessionOptionsSchema } from "@orvlet/shared/external-agents";
import type { CommandAck } from "@orvlet/shared/orvlet-protocol-v4";
import { createComposerSubmissionConfig } from "../src/v4/composer/composerSubmissionConfig.js";
import { useExternalAgentTaskOptions } from "../src/v4/useExternalAgentTaskOptions.js";
void testDom;

test("external Plan freezes independently of an Orvlet model and later draft edits", () => {
  const draft = { mode: "build", planEnabled: true };
  assert.equal(createComposerSubmissionConfig(draft, null), null, "native submission still needs a verified model");
  const queued = createComposerSubmissionConfig(draft, null, true)!;
  assert.deepEqual(queued, { mode: "build", planEnabled: true });
  assert.equal(Object.isFrozen(queued), true);
  draft.planEnabled = false;
  assert.equal(queued.planEnabled, true);
  assert.deepEqual(createComposerSubmissionConfig(draft, null, true), { mode: "build", planEnabled: false });
  assert.equal(createComposerSubmissionConfig({ mode: "unsupported" }, null, true), null);
});

test("transport capability is optional, validated and cannot be inferred from ACP plan options", () => {
  const legacy = { options: [{ id: "agent", name: "Agent", category: "other", currentValue: "plan", values: [{ id: "plan", name: "Plan" }] }], commands: [] };
  assert.equal(externalAgentSessionOptionsSchema.parse(legacy).execution, undefined);
  assert.equal(externalAgentSessionOptionsSchema.safeParse({ ...legacy, execution: { transport: "acp", planMode: true } }).success, false);
  assert.equal(externalAgentSessionOptionsSchema.safeParse({ ...legacy, execution: { transport: "opencode-http", planMode: "yes" } }).success, false);
});

test("one target-scoped task options owner refuses capability from a stale remote route", async () => {
  const node = document.createElement("div"); document.body.append(node); const root = createRoot(node);
  const requests: ((ack: CommandAck) => void)[] = [];
  const dispatch = () => new Promise<CommandAck>(resolve => requests.push(resolve));
  let control!: ReturnType<typeof useExternalAgentTaskOptions>;
  function Probe({ route }: { route: string }) {
    control = useExternalAgentTaskOptions({ workspaceKey: JSON.stringify(["remote-identity", route]), sessionId: "same-task", agentId: "opencode", dispatch });
    return <span>{control.options?.execution?.planMode ? "Plan" : "closed"}</span>;
  }
  const answer = (planMode: boolean): CommandAck => ({ commandId: "fixture", status: "accepted", revisionAtDecision: 0, result: { type: "externalAgentOptions", agentId: "opencode", options: { options: [], commands: [], execution: { transport: "opencode-http", planMode } } } });
  try {
    await act(async () => root.render(<Probe route="A" />));
    assert.equal(requests.length, 0);
    let old!: Promise<void>; await act(async () => { old = control.refresh(); });
    await act(async () => root.render(<Probe route="B" />));
    await act(async () => { requests[0]!(answer(true)); await old; });
    assert.equal(node.textContent, "closed");
    let fresh!: Promise<void>; await act(async () => { fresh = control.refresh(); });
    await act(async () => { requests[1]!(answer(true)); await fresh; });
    assert.equal(node.textContent, "Plan");
    await act(async () => root.render(<Probe route="A" />));
    assert.equal(node.textContent, "closed");
  } finally { await act(async () => root.unmount()); node.remove(); }
});

test("restricted HTTP mode menu changes only Plan and exposes no permission choices", async () => {
  const { V4ComposerModeSwitch } = await import("../src/v4/composer/V4ComposerModeControls.js");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
  const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const node = document.createElement("div"); document.body.append(node); const root = createRoot(node);
  const switched: string[] = [];
  const services = { systemService: {}, settingService: { get: async () => ({ shortcutBindings: {} }) } };
  try {
    await act(async () => root.render(<ServiceProvider services={services as never}><PlatformProvider platform={{} as never}><TabStoreProvider><OrvletIntlProvider><TooltipProvider><V4ComposerModeSwitch workspacePath="/fixture" externalPlanOnly draftConfig={{ mode: "yolo", planEnabled: false }} activeConfigPicker="mode" onConfigPickerOpenChange={() => {}} onSwitchMode={value => switched.push(value)} /></TooltipProvider></OrvletIntlProvider></TabStoreProvider></PlatformProvider></ServiceProvider>));
    assert.equal(document.querySelectorAll('[role="menuitemcheckbox"]').length, 1);
    const radios = [...document.querySelectorAll('[role="menuitemradio"]')];
    assert.deepEqual(radios.map(item => item.textContent), ["Code"]);
    for (const mode of ["edit", "yolo", "turbo", "auto"]) assert.equal(document.querySelector(`[data-testid="chat-mode-select-item-${mode}"]`), null);
    await act(async () => (document.querySelector('[role="menuitemcheckbox"]') as HTMLElement).click());
    assert.deepEqual(switched, ["plan"]);
  } finally { await act(async () => root.unmount()); node.remove(); }
});

test("external HTTP send preserves frozen Plan on and off without sending a model or permission mode", async () => {
  const { sendExternalAgentText } = await import("../src/v4/externalAgentSend.js");
  const calls: Record<string, unknown>[] = [];
  const draft = { mode: "yolo", planEnabled: true };
  const frozen = createComposerSubmissionConfig(draft, null, true)!;
  draft.planEnabled = false;
  for (const execution of [{ planEnabled: frozen.planEnabled }, { planEnabled: false }, undefined]) {
    await sendExternalAgentText({
      text: "fixture prompt", attachments: [], sessionId: "http-task", workspaceKey: "fixture",
      execution,
      dispatchCommand: async (_type, payload) => { calls.push(payload); return { commandId: "fixture", status: "accepted", revisionAtDecision: 0 }; },
      onDraftCreated: () => assert.fail("existing task must not be created again"),
    });
  }
  assert.deepEqual(calls.map(call => call.planEnabled), [true, false, undefined]);
  for (const call of calls) {
    assert.equal(Object.hasOwn(call, "mode"), false);
    assert.equal(Object.hasOwn(call, "modelSelection"), false);
  }
  assert.equal(Object.hasOwn(calls[2]!, "planEnabled"), false, "ACP has no new execution field");
});
