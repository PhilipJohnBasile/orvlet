import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, IServiceAccessor } from "@orvlet/shared";
import type { CommandEnvelope, ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { V4ConversationContext } from "../src/v4/V4ConversationContext.js";
import { V4InteractionDialogs } from "../src/v4/V4InteractionDialogs.js";

const question = "I infer this is for one person's houseplants. Is that right?";
const correction = "Actually my roommate and I share plant care; record who last watered each plant.";
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });

for (const { refresh, written } of [
  { refresh: false, written: false }, { refresh: true, written: false }, { refresh: true, written: true },
]) {
  test(`free-text response survives native dialog submission (snapshot refresh=${refresh}, written=${written})`, async (t) => {
    const container = testDom.window.document.getElementById("root")!;
    const root = createRoot(container);
    t.after(async () => { await act(async () => root.unmount()); });
    const commands: CommandEnvelope[] = [];
    const composer = testDom.window.document.createElement("textarea");
    composer.dataset.testid = "v4-composer";
    const anchor = testDom.window.document.createElement("div");
    anchor.setAttribute("data-approval-anchor", "correction-call");
    testDom.window.document.body.append(composer, anchor);
    composer.focus();
    t.after(() => { composer.remove(); anchor.remove(); });
    const requestId = `correction-${refresh}`;
    const pending = {
      interactionId: requestId,
      payload: { kind: "userInput", toolName: "AskUserQuestion", toolCallId: "correction-call", prompt: question, freeText: true,
        ...(written ? { input: { questions: [{ question, header: "Overview", options: [], multiSelect: false, freeText: true }] } } : {
        questions: [{ question, header: "Overview", options: [
          { label: "Yes", value: "Yes" }, { label: "Needs changes", value: "Needs changes" },
        ] }],
        }),
      },
    };
    const snapshot = { sessionId: requestId, pendingInteractions: [pending], timeline: [] } as unknown as ConversationSnapshot;
    const services = { settingService: { get: async () => ({}), update: async () => undefined },
      broadcastService: {}, orvletAgentService: {},
    } as unknown as IServiceAccessor;
    const platform = { showTaskNotification: async () => undefined } as unknown as IPlatformService;
    const context = { sendCommand: async (command: CommandEnvelope) => {
      commands.push(command);
      return { commandId: command.commandId, status: "accepted", revisionAtDecision: 1 };
    } };
    const render = async (value: ConversationSnapshot) => {
      await act(async () => root.render(
        <OrvletIntlProvider><TabStoreProvider><ServiceProvider services={services}>
          <PlatformProvider platform={platform}><V4ConversationContext.Provider value={context as never}>
            <V4InteractionDialogs sessionId={requestId} workspacePath="/tmp/row2098-correction-test" snapshot={value} />
          </V4ConversationContext.Provider></PlatformProvider>
        </ServiceProvider></TabStoreProvider></OrvletIntlProvider>,
      ));
      await flush();
    };
    await render(snapshot);
    const textarea = anchor.querySelector("textarea")!;
    assert.ok(textarea, "the answer field belongs to the inline approval");
    assert.ok(anchor.textContent?.includes(question));
    if (written) assert.ok(anchor.textContent?.includes("Overview"), "preserve the written question header");
    await act(async () => {
      textarea.dispatchEvent(new testDom.window.MouseEvent("pointerdown", { bubbles: true }));
      textarea.focus();
    });
    assert.equal(testDom.window.document.activeElement === textarea, true, "deliberate question input must not be redirected to the composer");
    const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(textarea, correction);
      textarea.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await flush();
    if (refresh) await render(structuredClone(snapshot));
    assert.equal(anchor.querySelector("textarea")!.value, correction);
    const submit = [...anchor.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Submit");
    assert.ok(submit);
    await act(async () => submit.click());
    await flush();
    const answer = commands.find((command) => command.type === "resolveInteraction");
    assert.ok(answer);
    assert.deepEqual(answer.payload, {
      interactionId: requestId,
      answer: { action: "accept", content: { answers: { [question]: correction }, answer_0: correction, answer: correction } },
    });
  });
}
