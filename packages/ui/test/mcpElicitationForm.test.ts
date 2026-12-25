// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpElicitationForm.test.ts
// specs/mcp-elicitation.md "Form": the rendered form shows the server's message as plain text with
// the untrusted-content note, renders every field kind, keeps Submit disabled until the answer is
// valid, sends exactly the typed values on Submit, and sends Decline/Cancel/Escape without values.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { buildMcpElicitationForm } from "@orvlet/shared/mcp-elicitation";
import {
  checkMcpElicitationForm,
  initialMcpElicitationFormValues,
  mcpElicitationFormContent,
} from "../src/mcpElicitation/mcpElicitationFormModel.ts";

const DOM_GLOBALS = ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "Node", "Event", "IS_REACT_ACT_ENVIRONMENT"] as const;

const FORM = buildMcpElicitationForm({
  serverName: "booking",
  message: "Book a table.\n<b>not bold</b> [link](https://example.com)",
  requestedSchema: {
    type: "object",
    properties: {
      party: { type: "integer", title: "Party size", minimum: 1, maximum: 12 },
      date: { type: "string", title: "Date", format: "date", description: "The evening of your visit" },
      seating: { type: "string", title: "Seating", enum: ["inside", "terrace"], enumNames: ["Inside", "Terrace"] },
      diet: { type: "array", title: "Dietary needs", items: { anyOf: [{ const: "veg", title: "Vegetarian" }, { const: "gf", title: "Gluten free" }] } },
      newsletter: { type: "boolean", title: "Send me the newsletter", default: false },
    },
    required: ["party", "date"],
  },
});

async function withDom(run: (dom: JSDOM, render: (element: unknown) => Promise<void>, container: HTMLElement) => Promise<void>) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
  const prior = new Map(DOM_GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of DOM_GLOBALS) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name],
    });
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
      },
      container,
    );
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

function button(container: HTMLElement, testId: string): HTMLButtonElement {
  const element = container.querySelector(`[data-testid='${testId}']`) as HTMLButtonElement | null;
  assert.ok(element, testId);
  return element;
}

async function type(dom: JSDOM, input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
}

async function click(dom: JSDOM, element: Element) {
  await act(async () => {
    element.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
  });
}

test("the model converts entered text to the schema's types and validates it", () => {
  const values = initialMcpElicitationFormValues(FORM.fields);
  assert.deepEqual(values, { party: "", date: "", seating: "", diet: [], newsletter: false });
  assert.equal(checkMcpElicitationForm(FORM.fields, values).valid, false);
  const filled = { ...values, party: "4", date: "2026-10-01", diet: ["gf"] };
  assert.deepEqual(mcpElicitationFormContent(FORM.fields, filled), { party: 4, date: "2026-10-01", diet: ["gf"], newsletter: false });
  const check = checkMcpElicitationForm(FORM.fields, filled);
  assert.equal(check.valid, true);
  const tooMany = checkMcpElicitationForm(FORM.fields, { ...filled, party: "13" });
  assert.equal(tooMany.valid, false);
  assert.equal(tooMany.valid ? undefined : tooMany.errors.party, "At most 12");
});

test("the form marks the server's content, renders every field and submits only valid values", async () => {
  const { McpElicitationForm } = await import("../src/mcpElicitation/McpElicitationForm.tsx");
  await withDom(async (dom, render, container) => {
    const answers: unknown[] = [];
    await render(createElement(McpElicitationForm, { interactionId: "i1", form: FORM, onRespond: (answer: unknown) => answers.push(answer) }));
    assert.equal(container.querySelector("[data-testid='mcp-elicitation-title']")?.textContent, "Request from MCP server “booking”");
    assert.match(container.querySelector("[data-testid='mcp-elicitation-untrusted']")?.textContent ?? "", /come from the MCP server, not from Orvlet/u);
    const message = container.querySelector("[data-testid='mcp-elicitation-message']")!;
    // Plain text: no HTML or Markdown rendering, no link.
    assert.equal(message.textContent, "Book a table.\n<b>not bold</b> [link](https://example.com)");
    assert.equal(message.querySelector("b, a"), null);
    const party = container.querySelector("#mcp-elicitation-i1-party") as HTMLInputElement;
    const date = container.querySelector("#mcp-elicitation-i1-date") as HTMLInputElement;
    assert.equal(party.type, "number");
    assert.equal(date.type, "date");
    assert.equal(container.querySelectorAll("input[type='radio']").length, 3, "No choice, Inside, Terrace");
    assert.equal(container.querySelectorAll("[role='checkbox']").length, 3, "two diet options and the newsletter");
    assert.match(container.textContent ?? "", /The evening of your visit/u);

    const submit = button(container, "mcp-elicitation-submit");
    assert.equal(submit.disabled, true);
    await type(dom, party, "40");
    await type(dom, date, "2026-10-01");
    assert.equal(submit.disabled, true, "40 is above the maximum");
    await type(dom, party, "4");
    const terrace = [...container.querySelectorAll("input[type='radio']")].find((input) => (input as HTMLInputElement).value === "terrace")!;
    await click(dom, terrace);
    const glutenFree = [...container.querySelectorAll("label")].find((label) => label.textContent === "Gluten free")!.querySelector("[role='checkbox']")!;
    await click(dom, glutenFree);
    assert.equal(submit.disabled, false);
    await click(dom, submit);
    assert.deepEqual(answers, [
      { action: "accept", content: { party: 4, date: "2026-10-01", seating: "terrace", diet: ["gf"], newsletter: false } },
    ]);
  });
});

test("Decline, Cancel and Escape answer without values", async () => {
  const { McpElicitationForm } = await import("../src/mcpElicitation/McpElicitationForm.tsx");
  await withDom(async (dom, render, container) => {
    const answers: unknown[] = [];
    await render(createElement(McpElicitationForm, { interactionId: "i2", form: FORM, onRespond: (answer: unknown) => answers.push(answer) }));
    await click(dom, button(container, "mcp-elicitation-decline"));
    await click(dom, button(container, "mcp-elicitation-cancel"));
    const root = container.querySelector("[data-testid='mcp-elicitation-form']")!;
    await act(async () => {
      root.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.deepEqual(answers, [{ action: "decline" }, { action: "cancel" }, { action: "cancel" }]);
  });
});

test("a missing or unreadable form cannot be submitted, only declined or cancelled", async () => {
  const { McpElicitationForm } = await import("../src/mcpElicitation/McpElicitationForm.tsx");
  await withDom(async (_dom, render, container) => {
    await render(createElement(McpElicitationForm, { interactionId: "i3", form: undefined, onRespond: () => undefined }));
    assert.equal(button(container, "mcp-elicitation-submit").disabled, true);
    assert.equal(button(container, "mcp-elicitation-decline").disabled, false);
    assert.match(container.textContent ?? "", /cannot show/u);
  });
});

test("the form shows the time left, cannot be submitted after the call ended, and masks secret-looking fields", async () => {
  const { McpElicitationForm } = await import("../src/mcpElicitation/McpElicitationForm.tsx");
  const secretForm = buildMcpElicitationForm({
    serverName: "vault",
    message: "Unlock",
    requestedSchema: { type: "object", properties: { api_token: { type: "string" } } },
    expiresAt: Date.now() + 20_000,
  });
  await withDom(async (_dom, render, container) => {
    await render(createElement(McpElicitationForm, { interactionId: "i4", form: secretForm, onRespond: () => undefined }));
    assert.match(container.querySelector("[data-testid='mcp-elicitation-time-left']")?.textContent ?? "", /ends in (19|20) s/u);
    assert.equal((container.querySelector("#mcp-elicitation-i4-api_token") as HTMLInputElement).type, "password");
    assert.match(container.querySelector("[data-testid='mcp-elicitation-secret-warning']")?.textContent ?? "", /looks like a password or key/u);
  });
  const ended = { ...FORM, expiresAt: Date.now() - 1 };
  await withDom(async (dom, render, container) => {
    const answers: unknown[] = [];
    await render(createElement(McpElicitationForm, { interactionId: "i5", form: ended, onRespond: (answer: unknown) => answers.push(answer) }));
    assert.match(container.querySelector("[data-testid='mcp-elicitation-time-left']")?.textContent ?? "", /has ended/u);
    assert.equal(button(container, "mcp-elicitation-submit").disabled, true);
    const submitHidden = container.querySelector("form button[type='submit']") as HTMLButtonElement;
    await act(async () => {
      submitHidden.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    });
    assert.deepEqual(answers, [], "nothing is sent after the call ended");
  });
});

test("an agent-sourced form names the agent, not an MCP server", async () => {
  const { McpElicitationForm } = await import("../src/mcpElicitation/McpElicitationForm.tsx");
  const agentForm = buildMcpElicitationForm({
    serverName: "Claude Code",
    message: "How should I approach this?",
    source: "agent",
    requestedSchema: {
      type: "object",
      properties: { strategy: { type: "string", enum: ["conservative", "balanced"] } },
      required: ["strategy"],
    },
  });
  await withDom(async (_dom, render, container) => {
    await render(createElement(McpElicitationForm, { interactionId: "i6", form: agentForm, onRespond: () => undefined }));
    assert.equal(container.querySelector("[data-testid='mcp-elicitation-title']")?.textContent, "Question from agent “Claude Code”");
    assert.match(container.querySelector("[data-testid='mcp-elicitation-untrusted']")?.textContent ?? "", /external agent, not from Orvlet/u);
  });
});

test("ACP Dismiss sends no answer and preserves a reopenable question", async () => {
  const { McpElicitationInteraction } = await import("../src/mcpElicitation/McpElicitationInteraction.tsx");
  await withDom(async (dom, render, container) => {
    const answers: unknown[] = [];
    await render(createElement(McpElicitationInteraction, {
      interactionId: "acp-dismiss", form: { ...FORM, source: "agent" }, urlRequest: undefined,
      resolve: async (_id, answer) => { answers.push(answer); return true; },
    }));
    await click(dom, button(container, "mcp-elicitation-cancel"));
    assert.deepEqual(answers, []);
    await click(dom, button(container, "acp-elicitation-reopen"));
    assert.ok(container.querySelector("[data-testid='mcp-elicitation-form']"));
    await click(dom, button(container, "mcp-elicitation-decline"));
    assert.deepEqual(answers, [{ action: "decline" }]);
  });
});

test("ACP Escape sends nothing, preserves typed intent on reopen, and recovered forms cannot answer", async () => {
  const { McpElicitationInteraction } = await import("../src/mcpElicitation/McpElicitationInteraction.tsx");
  await withDom(async (dom, render, container) => {
    const answers: unknown[] = [];
    const form = buildMcpElicitationForm({ serverName: "Peer", source: "agent", message: "Choose", requestedSchema: { type: "object", properties: { strategy: { type: "string", default: "retained intent" } } } });
    const resolve = async (_id: string, answer: unknown) => { answers.push(answer); return true; };
    await render(createElement(McpElicitationInteraction, { interactionId: "escape", form, urlRequest: undefined, resolve }));
    await act(async () => container.querySelector("[data-testid='mcp-elicitation-form']")!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    assert.deepEqual(answers, []);
    await click(dom, button(container, "acp-elicitation-reopen"));
    assert.equal((container.querySelector("input") as HTMLInputElement).value, "retained intent");
    await render(createElement(McpElicitationInteraction, { key: "cold", interactionId: "cold", form: { ...form, recovery: "awaiting-reissue" }, urlRequest: undefined, resolve }));
    assert.match(container.querySelector("[role='status']")!.textContent!, /must reissue/u);
    assert.equal(button(container, "mcp-elicitation-submit").disabled, true);
    assert.equal(button(container, "mcp-elicitation-decline").disabled, true);
    await click(dom, button(container, "mcp-elicitation-submit"));
    await click(dom, button(container, "mcp-elicitation-cancel"));
    await click(dom, button(container, "acp-elicitation-reopen"));
    assert.deepEqual(answers, []);
  });
});

// Row 3105: the form an `_x.ai/ask_user_question` request becomes (acp-ask-user-question.ts) shows
// in the same agent question panel; Submit returns offered labels, Dismiss sends nothing.
test("an ACP extension question renders as choices and returns only the offered labels", async () => {
  const { renderMcpElicitationInteraction } = await import("../src/mcpElicitation/McpElicitationInteraction.tsx");
  const form = buildMcpElicitationForm({
    serverName: "Grok Build", source: "agent", message: "3 questions",
    requestedSchema: { type: "object", required: ["q1", "q2", "q3"], properties: {
      q1: { type: "string", title: "Which approach?", oneOf: [{ const: "Strict", title: "Strict — Favor contracts" }, { const: "Loose", title: "Loose" }] },
      q2: { type: "array", title: "Which checks?", minItems: 1, items: { anyOf: [{ const: "Types", title: "Types" }, { const: "Tests", title: "Tests" }] } },
      q3: { type: "string", title: "Anything else?", minLength: 1 },
    } },
  });
  await withDom(async (dom, render, container) => {
    const answers: unknown[] = [];
    const pending = { interactionId: "xai-1", payload: { kind: "userInput", toolName: "AcpElicitation", mcpElicitation: form } };
    await render(renderMcpElicitationInteraction(pending as never, async (_id, answer) => { answers.push(answer); return true; }));
    assert.equal(container.querySelector("[data-testid='mcp-elicitation-title']")?.textContent, "Question from agent “Grok Build”");
    assert.match(container.textContent ?? "", /Strict — Favor contracts/u);
    await click(dom, button(container, "mcp-elicitation-cancel"));
    assert.deepEqual(answers, [], "Dismiss sends nothing");
    await click(dom, button(container, "acp-elicitation-reopen"));
    const submit = button(container, "mcp-elicitation-submit");
    assert.equal(submit.disabled, true, "every question must be answered");
    await click(dom, [...container.querySelectorAll("input[type='radio']")].find((input) => (input as HTMLInputElement).value === "Strict")!);
    await click(dom, [...container.querySelectorAll("label")].find((label) => label.textContent === "Tests")!.querySelector("[role='checkbox']")!);
    await type(dom, container.querySelector("#mcp-elicitation-xai-1-q3") as HTMLInputElement, "Keep it small");
    assert.equal(submit.disabled, false);
    await click(dom, submit);
    assert.deepEqual(answers, [{ action: "accept", content: { q1: "Strict", q2: ["Tests"], q3: "Keep it small" } }]);
  });
});
