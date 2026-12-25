// Row 2514: an A2UI action press returns `{version, actionId, callId, status, result}` to the
// running agent as its AskUserQuestion tool result. The surface carries the action ID; the
// elicitation dialog correlates the response and puts it in `answers`.
// Run with: cd packages/ui && pnpm exec tsx --test test/a2uiActionResponse.row2514.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { A2UI_BASIC_CATALOG_ID, a2uiActionId } from "@orvlet/shared/a2ui";
import { A2uiSurfaceBlock } from "../src/a2ui/A2uiSurfaceBlock.js";
import { A2uiActionResponderContext, type A2uiActionResponseRequest } from "../src/a2ui/A2uiParts.js";
import { ElicitationDialog } from "../src/ElicitationDialog.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";
import type { OrvletElicitationRequest } from "@orvlet/shared";

const SETTLE = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

const SURFACE = JSON.stringify([
  { version: "v0.9", createSurface: { surfaceId: "booking", catalogId: A2UI_BASIC_CATALOG_ID } },
  {
    version: "v0.9",
    updateComponents: {
      surfaceId: "booking",
      components: [
        { id: "root", component: "Column", children: ["intro", "go"] },
        { id: "intro", component: "Text", text: "Confirm the booking.", variant: "body" },
        { id: "goLabel", component: "Text", text: "Confirm" },
        {
          id: "go",
          component: "Button",
          variant: "primary",
          child: "goLabel",
          action: { event: { name: "confirm_booking", context: { start: "2026-03-20" } } },
        },
      ],
    },
  },
]);

const press = async (container: HTMLElement, label: string) => {
  const button = [...container.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === label);
  assert.ok(button, `button ${label}`);
  await act(async () => button.click());
  await SETTLE();
};

test("a surface button calls the responder with its action ID and call ID instead of a draft", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const requests: A2uiActionResponseRequest[] = [];
  try {
    await act(async () => {
      root.render(
        <OrvletIntlProvider>
          <InteractiveAnswerStateProvider scopeKey="row2514">
            <A2uiActionResponderContext.Provider
              value={{ respond: async (request) => void requests.push(request) }}
            >
              <A2uiSurfaceBlock source={SURFACE} sourceLabel="this question" stateKey="k" scope={null} />
            </A2uiActionResponderContext.Provider>
          </InteractiveAnswerStateProvider>
        </OrvletIntlProvider>,
      );
    });
    await SETTLE();
    const id = a2uiActionId("booking", "go", "confirm_booking");
    assert.equal(container.querySelector("[data-a2ui-action-id]")?.getAttribute("data-a2ui-action-id"), id);
    await press(container, "Confirm");
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.actionId, id);
    assert.equal(requests[0]!.callId, `${id}#1`);
    assert.deepEqual(requests[0]!.context, [{ key: "start", value: "2026-03-20" }]);
    assert.match(container.textContent!, /Action response sent to the agent/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("the elicitation dialog returns the pressed action as the AskUserQuestion answer", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const responses: Array<{ action: string; content?: Record<string, unknown> }> = [];
  const request: OrvletElicitationRequest = {
    type: "elicitation_request",
    taskId: "task-2514",
    traceId: "trace-2514" as OrvletElicitationRequest["traceId"],
    requestId: "request-2514",
    message: "Which action?",
    header: "Booking",
    options: [],
    questions: [{ question: "Which action?", header: "Booking", options: [] }],
    schema: { toolName: "AskUserQuestion", a2ui: SURFACE },
  };
  try {
    await act(async () => {
      root.render(
        <PlatformProvider platform={{} as never}><OrvletIntlProvider>
          <ElicitationDialog
            request={request}
            onRespond={(_id, action, content) => void responses.push({ action, content })}
          />
        </OrvletIntlProvider></PlatformProvider>,
      );
    });
    await SETTLE();
    await press(container, "Confirm");
    assert.equal(responses.length, 1);
    assert.equal(responses[0]!.action, "accept");
    const answers = responses[0]!.content?.answers as Record<string, string>;
    const returned = JSON.parse(answers["Which action?"]!) as Record<string, unknown>;
    assert.equal(returned.version, 1);
    assert.equal(returned.actionId, a2uiActionId("booking", "go", "confirm_booking"));
    assert.equal(returned.callId, `${a2uiActionId("booking", "go", "confirm_booking")}#1`);
    assert.equal(returned.status, "ok");
    assert.deepEqual(returned.result, {
      name: "confirm_booking",
      surfaceId: "booking",
      sourceComponentId: "go",
      timestamp: returned.result && (returned.result as Record<string, string>).timestamp,
      start: "2026-03-20",
    });
  } finally {
    await act(async () => root.unmount());
  }
});
