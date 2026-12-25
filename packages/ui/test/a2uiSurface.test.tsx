// A2UI surfaces (specs/a2ui-surfaces.md): Orvlet controls for the basic catalog, bindings, checks,
// refusals, untrusted framing, action drafts that send nothing, and `a2ui` fences in assistant scope.
// Run with: cd packages/ui && pnpm exec tsx --test test/a2uiSurface.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { A2UI_BASIC_CATALOG_ID } from "@orvlet/shared/a2ui";
import { ORDER_FORM_MESSAGES, MIXED_MESSAGES } from "../../../tests/fixtures/a2ui-fixture-mcp-server.mjs";
import { A2uiSurfaceBlock } from "../src/a2ui/A2uiSurfaceBlock.js";
import { McpA2uiSurface, readMcpA2uiMessages } from "../src/a2ui/McpA2uiSurface.js";
import { MessageResponse } from "../src/components/ai-elements/message.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { HtmlWidgetScopeContext } from "../src/visualization/HtmlWidgetBlock.js";
import { AnswerFollowUpTargetContext, type AnswerFollowUpRequest } from "../src/visualization/InteractiveAnswerFollowUp.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

function setControlValue(element: Element, value: string) {
  const view = testDom.window;
  const prototype = element instanceof view.HTMLTextAreaElement ? view.HTMLTextAreaElement.prototype : view.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new view.Event("input", { bubbles: true }));
}

const byLabel = (container: HTMLElement, text: string) => {
  const label = [...container.querySelectorAll("label")].find((entry) => entry.textContent === text);
  assert.ok(label, `label ${text}`);
  return container.ownerDocument.getElementById(label.htmlFor)!;
};
const button = (container: HTMLElement, text: string) => {
  const found = [...container.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === text);
  assert.ok(found, `button ${text}`);
  return found as HTMLButtonElement;
};

test("the fixture order surface renders with Orvlet controls, binds inputs and prepares a draft only on click", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const requests: AnswerFollowUpRequest[] = [];
  const target = { prepare: async (request: AnswerFollowUpRequest) => (requests.push(request), "placed" as const) };
  const fetches: unknown[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (...args: unknown[]) => (fetches.push(args), new Response("{}"))) as typeof fetch;
  const render = (show = true) =>
    act(async () =>
      root.render(
        <InteractiveAnswerStateProvider scopeKey="owner">
          <AnswerFollowUpTargetContext.Provider value={target}>
            {show ? (
              <A2uiSurfaceBlock source={JSON.stringify(ORDER_FORM_MESSAGES)} sourceLabel="A2ui fixture" stateKey="k" scope={{ workspaceKey: "/p", sessionId: "task", responseKey: "call-1" }} />
            ) : null}
          </AnswerFollowUpTargetContext.Provider>
        </InteractiveAnswerStateProvider>,
      ),
    );
  try {
    await render();
    await settle();
    const text = container.textContent!;
    assert.match(text, /From A2ui fixture/u);
    assert.match(text, /nothing is sent without you/u);
    assert.match(text, /Coffee order/u);
    assert.match(text, /Espresso.*\$2\.50.*Flat white.*\$3\.75/su, "template list with formatCurrency");
    assert.match(text, /Several cups/u, "pluralize of the bound quantity");
    assert.match(text, /does not send this surface’s data back/u, "sendDataModel is stated and ignored");
    const buy = button(container, "Place order");
    assert.equal(buy.disabled, true, "a failing check disables the button");
    assert.match(text, /Enter your name to order/u);
    await act(async () => setControlValue(byLabel(container, "Your name"), "Ada"));
    assert.match(container.textContent!, /Hello Ada, pick your drink/u, "the binding updates formatString");
    assert.equal(button(container, "Place order").disabled, false);
    const radios = [...container.querySelectorAll('input[type="radio"]')] as HTMLInputElement[];
    assert.deepEqual(radios.map((radio) => radio.checked), [false, true, false]);
    await act(async () => radios[2]!.click());
    await act(async () => setControlValue(byLabel(container, "Cups"), "1"));
    assert.match(container.textContent!, /One cup/u);
    assert.equal(requests.length, 0, "changing inputs prepares nothing");
    await act(async () => button(container, "Place order").click());
    await settle();
    assert.equal(requests.length, 1);
    assert.deepEqual(
      { ...requests[0], text: undefined },
      { workspaceKey: "/p", sessionId: "task", responseKey: "call-1", componentId: "a2ui:order:buy", text: undefined },
    );
    assert.equal(requests[0]!.text, 'A2UI action "place_order" from surface "order" (A2ui fixture), component "buy":\nactionId: order/buy/place_order\ncallId: order/buy/place_order#1\ncustomer: Ada\nsize: ["l"]\ncups: 1');
    assert.ok(!requests[0]!.text.includes("A2UI_FIXTURE_UNFORWARDED_VALUE"), "the rest of the data model is not forwarded");
    assert.match(container.textContent!, /Draft ready in the message box/u);
    // Values survive a remount through the interaction owner.
    await render(false);
    assert.equal(container.querySelector('[data-testid="a2ui-surface-block"]'), null);
    await render();
    assert.equal((byLabel(container, "Your name") as HTMLInputElement).value, "Ada");
    await act(async () => button(container, "Reset values").click());
    assert.equal((byLabel(container, "Your name") as HTMLInputElement).value, "");
    // Without a scope there is no draft and the button says why.
    await act(async () =>
      root.render(
        <A2uiSurfaceBlock source={JSON.stringify(ORDER_FORM_MESSAGES)} sourceLabel="A2ui fixture" stateKey="other" scope={null} />,
      ),
    );
    assert.match(container.textContent!, /Actions open a draft only inside the conversation/u);
    assert.equal(fetches.length, 0, "no network request");
  } finally {
    globalThis.fetch = originalFetch;
    await act(async () => root.unmount());
  }
});

test("unsupported parts are refused visibly; remote images are not loaded", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<A2uiSurfaceBlock source={JSON.stringify(MIXED_MESSAGES)} sourceLabel="mixed" stateKey="m" scope={null} />));
    const text = container.textContent!;
    assert.match(text, /Video is not shown in Orvlet/u);
    assert.match(text, /Shop front · Remote image not loaded \(images\.example\.com\)/u);
    assert.match(text, /Missing component missing/u);
    assert.match(text, /catalog https:\/\/example\.com\/custom-catalog\.json, which Orvlet does not render/u);
    assert.match(text, /Message 1: Unsupported A2UI version/u);
    assert.equal(container.querySelectorAll("img").length, 0);
    const v = "v0.9";
    const pixel = "data:image/png;base64,iVBORw0KGgo=";
    const cyclic = [
      { version: v, createSurface: { surfaceId: "c", catalogId: A2UI_BASIC_CATALOG_ID } },
      {
        version: v,
        updateComponents: {
          surfaceId: "c",
          components: [
            { id: "root", component: "Column", children: ["loop", "pic", "tabs", "modal", "html"] },
            { id: "loop", component: "Card", child: "loop" },
            { id: "pic", component: "Image", url: pixel, description: "Dot" },
            { id: "tabs", component: "Tabs", tabs: [{ title: "One", child: "t1" }, { title: "Two", child: "t2" }] },
            { id: "t1", component: "Text", text: "First tab" },
            { id: "t2", component: "Text", text: "Second tab" },
            { id: "modal", component: "Modal", trigger: "t1", content: "secret" },
            { id: "secret", component: "Text", text: "Modal body" },
            { id: "html", component: "Text", text: "<img src=x onerror=alert(1)>" },
          ],
        },
      },
    ];
    await act(async () => root.render(<A2uiSurfaceBlock source={JSON.stringify(cyclic)} sourceLabel="cyclic" stateKey="c" scope={null} />));
    assert.match(container.textContent!, /Component loop contains itself/u);
    assert.equal(container.querySelectorAll("img").length, 1, "a bounded data: image is drawn");
    assert.equal(container.querySelector("img")!.getAttribute("alt"), "Dot");
    assert.match(container.textContent!, /<img src=x onerror=alert\(1\)>/u, "agent text is plain text");
    const drawn = () => container.querySelector("[data-a2ui-surface]")!.textContent!;
    assert.doesNotMatch(drawn(), /Modal body/u);
    await act(async () => button(container, "Show details").click());
    assert.match(drawn(), /Modal body/u, "a modal is an inline disclosure");
    const frame = container.querySelector('[data-testid="a2ui-surface-block"] .overflow-auto') as HTMLElement;
    assert.equal(frame.style.contain, "content", "the surface is clipped to its frame");
  } finally {
    await act(async () => root.unmount());
  }
});

test("MCP rows draw the captured surface; a2ui fences render only in assistant scope", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const json = JSON.stringify(ORDER_FORM_MESSAGES);
  try {
    assert.equal(readMcpA2uiMessages({ display: { kind: "mcp_tool", a2uiMessagesJson: json } }), json);
    assert.equal(readMcpA2uiMessages({ display: { kind: "bash", a2uiMessagesJson: json } }), null);
    await act(async () =>
      root.render(<McpA2uiSurface raw={{ display: { kind: "mcp_tool", a2uiMessagesJson: json } }} toolCallId="t" serverLabel="A2ui fixture" workspacePath="/p" finished />),
    );
    assert.match(container.textContent!, /From A2ui fixture/u);
    await act(async () =>
      root.render(<McpA2uiSurface raw={{ display: { kind: "mcp_tool", a2uiMessagesJson: '{"orvletA2uiCapture":"tooLarge"}' } }} toolCallId="t" serverLabel="x" workspacePath="/p" finished />),
    );
    assert.match(container.textContent!, /larger than 64 KiB/u);
    const answer = `Here is the order form.\n\n\`\`\`a2ui\n${json}\n\`\`\`\n`;
    const scope = { workspaceKey: "/p", taskId: "task", responseKey: "row-1" };
    await act(async () =>
      root.render(
        <OrvletIntlProvider initialLocale="en-US">
          <HtmlWidgetScopeContext.Provider value={scope}>
            <MessageResponse streaming={false}>{answer}</MessageResponse>
          </HtmlWidgetScopeContext.Provider>
        </OrvletIntlProvider>,
      ),
    );
    await settle();
    assert.ok(container.querySelector('[data-testid="a2ui-surface-block"]'), "assistant scope renders the surface");
    assert.match(container.textContent!, /From this answer/u);
    await act(async () =>
      root.render(
        <OrvletIntlProvider initialLocale="en-US">
          <TooltipProvider>
            <MessageResponse streaming={false}>{answer}</MessageResponse>
          </TooltipProvider>
        </OrvletIntlProvider>,
      ),
    );
    await settle();
    assert.equal(container.querySelector('[data-testid="a2ui-surface-block"]'), null, "without assistant scope the fence stays code");
  } finally {
    await act(async () => root.unmount());
  }
});
