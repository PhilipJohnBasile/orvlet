// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/approvalKeyboardArming.test.tsx
// specs/tool-approvals.md, "Keyboard arming after focus changes": answer keys (Enter, Space, digits)
// are ignored for the arming delay after an approval surface appears, gains focus or the window is
// activated, auto-repeats never answer, and clicks stay immediate. Exercises the arming model with a
// fake clock and the real permission panel, plan approval and MCP form in jsdom with real time.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import type { OrvletElicitationRequest, OrvletPermissionRequest } from "@orvlet/shared";
import { buildMcpElicitationForm } from "@orvlet/shared/mcp-elicitation";
import { PERMISSION_FULL_ACCESS_OPTION_ID } from "@orvlet/shared/orvlet-protocol-v4";
import {
  APPROVAL_COMMAND_RELEASE_GAP_MS,
  APPROVAL_KEYBOARD_ARMING_DELAY_MS,
  createApprovalKeyboardArming,
  isApprovalAnswerKey,
} from "../src/lib/approvalKeyboardArming.ts";

const AFTER_DELAY_MS = APPROVAL_KEYBOARD_ARMING_DELAY_MS + 150;

// ---------------------------------------------------------------------------------------------
// The arming model (fake clock)
// ---------------------------------------------------------------------------------------------

test("the arming delay is a named constant in the range other apps use", () => {
  assert.ok(APPROVAL_KEYBOARD_ARMING_DELAY_MS >= 500 && APPROVAL_KEYBOARD_ARMING_DELAY_MS <= 1000);
});

test("answer keys: Enter always, Space and plain digits outside text fields", () => {
  const button = { tagName: "BUTTON" };
  const textarea = { tagName: "TEXTAREA" };
  const textInput = { tagName: "INPUT", type: "text" };
  const checkbox = { tagName: "INPUT", type: "checkbox" };
  assert.equal(isApprovalAnswerKey({ key: "Enter" }, button), true);
  assert.equal(isApprovalAnswerKey({ key: "Enter", metaKey: true }, button), true);
  assert.equal(isApprovalAnswerKey({ key: "Enter" }, textarea), true);
  assert.equal(isApprovalAnswerKey({ key: "Enter" }, textInput), true);
  assert.equal(isApprovalAnswerKey({ key: " " }, button), true);
  assert.equal(isApprovalAnswerKey({ key: " " }, checkbox), true);
  assert.equal(isApprovalAnswerKey({ key: "1" }, button), true);
  assert.equal(isApprovalAnswerKey({ key: "1", metaKey: true }, button), false);
  assert.equal(isApprovalAnswerKey({ key: "1", ctrlKey: true }, button), false);
  assert.equal(isApprovalAnswerKey({ key: "1", altKey: true }, button), false);
  assert.equal(isApprovalAnswerKey({ key: " " }, textarea), false);
  assert.equal(isApprovalAnswerKey({ key: "1" }, textInput), false);
  assert.equal(isApprovalAnswerKey({ key: "1" }, { tagName: "DIV", isContentEditable: true }), false);
  for (const key of ["ArrowDown", "ArrowUp", "Tab", "Escape", "a"]) {
    assert.equal(isApprovalAnswerKey({ key }, button), false, key);
  }
});

test("model: disarmed for the delay, armed after it, disarmed again by a reset", () => {
  let now = 1_000;
  const arming = createApprovalKeyboardArming({ now: () => now });
  assert.equal(arming.isArmed(), false);
  assert.equal(arming.admitKeyDown({ key: "Enter", code: "Enter" }), false);
  arming.releaseKey({ key: "Enter", code: "Enter" });
  now += APPROVAL_KEYBOARD_ARMING_DELAY_MS - 1;
  assert.equal(arming.isArmed(), false);
  assert.equal(arming.msUntilArmed(), 1);
  now += 1;
  assert.equal(arming.isArmed(), true);
  assert.equal(arming.admitKeyDown({ key: "Enter", code: "Enter" }), true);
  arming.disarm();
  assert.equal(arming.isArmed(), false);
  assert.equal(arming.admitKeyDown({ key: "1", code: "Digit1" }), false);
});

test("model: auto-repeat never answers, and a refused key stays refused until released", () => {
  let now = 0;
  const arming = createApprovalKeyboardArming({ now: () => now });
  // Held across the focus change: the first event the surface sees is already a repeat.
  assert.equal(arming.admitKeyDown({ key: "Enter", code: "Enter", repeat: true }), false);
  now += AFTER_DELAY_MS;
  assert.equal(arming.isArmed(), true);
  assert.equal(arming.admitKeyDown({ key: "Enter", code: "Enter", repeat: true }), false);
  // Even an unflagged event for the still-held key is refused.
  assert.equal(arming.admitKeyDown({ key: "Enter", code: "Enter" }), false);
  assert.equal(arming.releaseKey({ key: "Enter", code: "Enter" }), true, "its key-up is cancelled");
  assert.equal(arming.admitKeyDown({ key: "Enter", code: "Enter" }), true, "a fresh press counts");
  assert.equal(arming.releaseKey({ key: "Enter", code: "Enter" }), false);
  // Losing window focus forgets held keys (their key-up goes to another app).
  arming.admitKeyDown({ key: "2", code: "Digit2", repeat: true });
  arming.forgetHeldKeys();
  assert.equal(arming.admitKeyDown({ key: "2", code: "Digit2" }), true);
});

test("model: a pointer press arms at once; a clock that goes backwards restarts the delay", () => {
  let now = 5_000;
  const arming = createApprovalKeyboardArming({ now: () => now });
  arming.armByPointer();
  assert.equal(arming.isArmed(), true);
  arming.disarm();
  assert.equal(arming.isArmed(), false);
  now -= 10_000;
  assert.equal(arming.isArmed(), false);
  now += AFTER_DELAY_MS;
  assert.equal(arming.isArmed(), true);
});

test("model: a held command refused while disarmed stays refused past the delay until it pauses", () => {
  let now = 0;
  const arming = createApprovalKeyboardArming({ now: () => now });
  assert.equal(arming.admitCommand(), false, "disarmed");
  // The key keeps repeating every 80 ms, well past the delay.
  while (now < APPROVAL_KEYBOARD_ARMING_DELAY_MS * 3) {
    now += 80;
    assert.equal(arming.admitCommand(), false, `repeat at ${now} ms`);
  }
  assert.equal(arming.isArmed(), true);
  // Released: the next press comes after a pause longer than any repeat interval.
  now += APPROVAL_COMMAND_RELEASE_GAP_MS;
  assert.equal(arming.admitCommand(), true);
  // A fresh, armed press is not throttled by its own repeats' rule.
  now += 10;
  assert.equal(arming.admitCommand(), true);
});

// ---------------------------------------------------------------------------------------------
// Real surfaces in jsdom (real time)
// ---------------------------------------------------------------------------------------------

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
  const { PlatformProvider } = await import("../src/hooks/usePlatform.tsx");
  const container = dom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await run(
      dom,
      async (element) => {
        await act(async () => root.render(createElement(PlatformProvider, { platform: {} as never }, createElement(OrvletIntlProvider, null, element as never))));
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

async function key(
  dom: JSDOM,
  target: Element,
  init: { key: string; code?: string; repeat?: boolean; metaKey?: boolean },
) {
  await act(async () => {
    target.dispatchEvent(
      new dom.window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
    );
    target.dispatchEvent(
      new dom.window.KeyboardEvent("keyup", { bubbles: true, cancelable: true, key: init.key, code: init.code }),
    );
  });
}

async function keyDownOnly(dom: JSDOM, target: Element, init: { key: string; code?: string; repeat?: boolean }) {
  await act(async () => {
    target.dispatchEvent(new dom.window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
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

function permissionRequest(requestId = "req-1"): OrvletPermissionRequest {
  return {
    type: "permission_request",
    taskId: "task-arming",
    traceId: "trace-arming" as OrvletPermissionRequest["traceId"],
    requestId,
    kind: "execute",
    description: "Run the project tests",
    title: "Bash",
    options: [
      { optionId: "once", kind: "allow_once", name: "Allow", response: { decision: "allow" } },
      { optionId: "always", kind: "allow_always", name: "Always allow this command", response: { decision: "allow" } },
      { optionId: "deny", kind: "reject_once", name: "Deny", response: { decision: "deny" } },
    ],
    raw: { toolName: "Bash", rawInput: { command: "npm test" } },
  };
}

async function renderPermissionPanel(render: Render, container: HTMLElement, answers: string[], request = permissionRequest()) {
  const { PermissionDialog } = await import("../src/PermissionDialog.tsx");
  await render(
    createElement(PermissionDialog, {
      request,
      workspacePath: "/tmp/project",
      onRespond: (_requestId: string, option: { optionId: string }) => {
        answers.push(option.optionId);
      },
    }),
  );
  const panel = container.querySelector<HTMLElement>("[data-testid='permission-panel']");
  assert.ok(panel, "the permission panel renders");
  return panel;
}

function firstOption(container: HTMLElement): HTMLButtonElement {
  const option = container.querySelector<HTMLButtonElement>("[data-permission-option-kind='allowOnce']");
  assert.ok(option);
  return option;
}

test("permission panel: Enter and digits within the delay are ignored, then work after it", async () => {
  await withDom(async (dom, render, container) => {
    const answers: string[] = [];
    const panel = await renderPermissionPanel(render, container, answers);
    const option = firstOption(container);
    assert.equal(dom.window.document.activeElement, option, "the panel takes keyboard focus");
    assert.equal(panel.getAttribute("data-approval-keys"), "paused");
    assert.match(panel.textContent ?? "", /Keys are paused for a moment/u);

    await key(dom, option, { key: "Enter", code: "Enter" });
    await key(dom, option, { key: "1", code: "Digit1" });
    await key(dom, option, { key: " ", code: "Space" });
    assert.deepEqual(answers, [], "nothing is answered while disarmed");

    await settle(AFTER_DELAY_MS);
    assert.equal(panel.getAttribute("data-approval-keys"), "armed");
    assert.doesNotMatch(panel.textContent ?? "", /Keys are paused/u);
    await key(dom, option, { key: "Enter", code: "Enter" });
    assert.deepEqual(answers, ["once"], "Enter answers after the delay");
  });
});

test("permission panel: a digit after the delay answers immediately", async () => {
  await withDom(async (dom, render, container) => {
    const answers: string[] = [];
    await renderPermissionPanel(render, container, answers);
    await settle(AFTER_DELAY_MS);
    await key(dom, firstOption(container), { key: "3", code: "Digit3" });
    assert.deepEqual(answers, ["deny"]);
  });
});

test("permission panel: an auto-repeat that started before focus never answers", async () => {
  await withDom(async (dom, render, container) => {
    const answers: string[] = [];
    await renderPermissionPanel(render, container, answers);
    const option = firstOption(container);
    // The key went down in another app; only repeats reach Orvlet, before and after the delay.
    await keyDownOnly(dom, option, { key: "Enter", code: "Enter", repeat: true });
    await settle(AFTER_DELAY_MS);
    await keyDownOnly(dom, option, { key: "Enter", code: "Enter", repeat: true });
    await keyDownOnly(dom, option, { key: "1", code: "Digit1", repeat: true });
    assert.deepEqual(answers, []);
    // Release, then a fresh press answers.
    await act(async () => {
      option.dispatchEvent(new dom.window.KeyboardEvent("keyup", { bubbles: true, key: "Enter", code: "Enter" }));
    });
    await key(dom, option, { key: "Enter", code: "Enter" });
    assert.deepEqual(answers, ["once"]);
  });
});

test("permission panel: a click answers immediately, without waiting for the delay", async () => {
  await withDom(async (dom, render, container) => {
    const answers: string[] = [];
    const panel = await renderPermissionPanel(render, container, answers);
    assert.equal(panel.getAttribute("data-approval-keys"), "paused");
    await click(dom, firstOption(container));
    assert.deepEqual(answers, ["once"]);
  });
});

// Chromium moves focus on mousedown and commits that React update before click.
// jsdom does neither automatically for a dispatched MouseEvent.
async function pressOption(dom: JSDOM, target: HTMLButtonElement, cancel = false) {
  const fire = (type: string) =>
    target.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, detail: 1 }));
  await act(async () => {
    if (fire("pointerdown") && fire("mousedown")) target.focus();
  });
  await act(async () => {
    fire("pointerup");
    fire("mouseup");
    if (!cancel) fire("click");
  });
}

for (const method of ["second click", "Confirm", "Enter"] as const) {
  test(`the first Full access click only selects the row until ${method}`, async () => {
    await withDom(async (dom, render, container) => {
      const answers: string[] = [];
      const request = permissionRequest();
      request.options.push({
        optionId: PERMISSION_FULL_ACCESS_OPTION_ID,
        kind: "custom",
        name: "Full access",
        response: { decision: "allow" },
      });
      const panel = await renderPermissionPanel(render, container, answers, request);
      await click(dom, panel.querySelector("[data-testid='permission-other-options']")!);
      const full = panel.querySelector<HTMLButtonElement>('[role="option"][aria-label="Full access"]');
      assert.ok(full);
      await pressOption(dom, full, true);
      assert.equal(full.getAttribute("aria-selected"), "false", "an abandoned press does not select Full access");
      assert.deepEqual(answers, []);
      await pressOption(dom, full);
      await settle();
      assert.deepEqual(answers, [], "focus and click are one gesture");
      assert.equal(full.getAttribute("aria-selected"), "true");
      assert.equal(dom.window.document.activeElement, full);
      if (method === "second click") await pressOption(dom, full);
      if (method === "Confirm") await click(dom, panel.querySelector("[data-permission-confirm]")!);
      if (method === "Enter") await key(dom, full, { key: "Enter", code: "Enter" });
      assert.deepEqual(answers, [PERMISSION_FULL_ACCESS_OPTION_ID]);
    });
  });
}

test("permission panel: a click inside arms the keyboard at once", async () => {
  await withDom(async (dom, render, container) => {
    const answers: string[] = [];
    const panel = await renderPermissionPanel(render, container, answers);
    // Clicking the selected option answers, so press on the panel body instead.
    await click(dom, panel.querySelector("[data-testid='permission-title']")!);
    assert.equal(panel.getAttribute("data-approval-keys"), "armed");
    await key(dom, firstOption(container), { key: "Enter", code: "Enter" });
    assert.deepEqual(answers, ["once"]);
  });
});

test("permission panel: window activation and focus arriving from outside disarm it again", async () => {
  await withDom(async (dom, render, container) => {
    const answers: string[] = [];
    const panel = await renderPermissionPanel(render, container, answers);
    await settle(AFTER_DELAY_MS);
    assert.equal(panel.getAttribute("data-approval-keys"), "armed");

    // Orvlet brought forward (BLE "open", notification, keypad fallback): the window gains focus.
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.FocusEvent("focus"));
    });
    assert.equal(panel.getAttribute("data-approval-keys"), "paused");
    await key(dom, firstOption(container), { key: "Enter", code: "Enter" });
    assert.deepEqual(answers, []);

    await settle(AFTER_DELAY_MS);
    // Programmatic focus moving in from outside the panel (the composer) disarms too.
    const outside = dom.window.document.createElement("button");
    dom.window.document.body.appendChild(outside);
    await act(async () => {
      outside.focus();
      firstOption(container).focus();
    });
    assert.equal(panel.getAttribute("data-approval-keys"), "paused");
    await key(dom, firstOption(container), { key: "2", code: "Digit2" });
    assert.deepEqual(answers, []);

    await settle(AFTER_DELAY_MS);
    await key(dom, firstOption(container), { key: "Enter", code: "Enter" });
    assert.deepEqual(answers, ["once"]);
  });
});

test("permission panel: ⇧⌘Y and keypad approve are consumed without answering while disarmed", async () => {
  const { requestPermissionShortcut } = await import("../src/lib/permissionShortcuts.ts");
  await withDom(async (_dom, render, container) => {
    const answers: string[] = [];
    await renderPermissionPanel(render, container, answers);
    let handled = false;
    await act(async () => {
      handled = requestPermissionShortcut({ taskId: "task-arming", action: "approve" });
    });
    assert.equal(handled, true, "no misleading 'no pending request' toast");
    assert.deepEqual(answers, []);
    await settle(AFTER_DELAY_MS);
    await act(async () => {
      handled = requestPermissionShortcut({ taskId: "task-arming", action: "approve" });
    });
    assert.equal(handled, true);
    assert.deepEqual(answers, ["once"]);
  });
});

function planRequest(requestId: string): OrvletElicitationRequest {
  return {
    type: "elicitation_request",
    taskId: "task-plan",
    traceId: "trace-plan" as OrvletElicitationRequest["traceId"],
    requestId,
    message: "Approve the plan?",
    options: [
      { label: "Approve", value: "approve" },
      { label: "Keep planning", value: "reject" },
    ],
    schema: { interaction: "plan_approval", toolName: "ExitPlanMode" },
  };
}

test("closing a plan returns keyboard focus only to its original conversation", async () => {
  const { ElicitationDialog } = await import("../src/ElicitationDialog.tsx");
  await withDom(async (dom, render, container) => {
    const doc = dom.window.document;
    const pane = (requestId?: string, sessionId = "task-plan", replacement = false) =>
      createElement("div", null,
        createElement("button", { "data-testid": "v4-composer-input", id: "other" }),
        createElement("div", { "data-testid": "v4-session-pane-right", "data-session-id": sessionId },
          createElement("button", { "data-testid": "v4-composer-input", id: "target" }),
          requestId ? createElement(ElicitationDialog, {
            request: planRequest(requestId), onRespond: () => undefined,
          }) : null,
          replacement ? createElement("section", { "data-testid": "permission-panel" }) : null,
        ),
      );
    const open = async (id: string) => {
      await render(pane(id));
      assert.ok(doc.activeElement?.matches('[data-elicitation-dialog-card] [role="option"]'), id);
    };
    await open("focused");
    await render(pane());
    assert.equal(doc.activeElement?.id, "target");

    await open("changed");
    await render(pane(undefined, "another-task"));
    assert.equal(doc.activeElement, doc.body);

    await open("moved");
    container.querySelector<HTMLElement>("#other")!.focus();
    await render(pane());
    assert.equal(doc.activeElement?.id, "other");

    await open("replaced");
    await render(pane(undefined, "task-plan", true));
    assert.equal(doc.activeElement, doc.body);

    await open("detached");
    await render(null);
    assert.equal(doc.activeElement, doc.body);
  });
});

test("plan approval: Enter on the focused Approve is ignored within the delay, works after it, click is immediate", async () => {
  const { ElicitationDialog } = await import("../src/ElicitationDialog.tsx");
  await withDom(async (dom, render, container) => {
    const answers: unknown[] = [];
    await render(
      createElement(ElicitationDialog, {
        request: planRequest("plan-1"),
        onRespond: (_id: string, action: string, content?: Record<string, unknown>) => {
          answers.push({ action, content });
        },
      }),
    );
    const card = container.querySelector<HTMLElement>("[data-elicitation-dialog-card]")!;
    assert.equal(card.getAttribute("data-approval-keys"), "paused");
    const approve = dom.window.document.activeElement as HTMLElement;
    assert.equal(approve.textContent?.includes("Approve") || approve.getAttribute("role") === "option", true);
    await key(dom, approve, { key: "Enter", code: "Enter" });
    await key(dom, approve, { key: " ", code: "Space" });
    assert.deepEqual(answers, []);
    await settle(AFTER_DELAY_MS);
    assert.equal(card.getAttribute("data-approval-keys"), "armed");
    await key(dom, dom.window.document.activeElement as HTMLElement, { key: "Enter", code: "Enter" });
    assert.equal(answers.length, 1);
    assert.equal((answers[0] as { action: string }).action, "accept");
  });
  await withDom(async (dom, render, container) => {
    const answers: unknown[] = [];
    await render(
      createElement(ElicitationDialog, {
        request: planRequest("plan-2"),
        onRespond: (_id: string, action: string) => {
          answers.push(action);
        },
      }),
    );
    const option = container.querySelector<HTMLElement>("[data-elicitation-dialog-card] [role='option']")!;
    await click(dom, option);
    assert.deepEqual(answers, ["accept"], "a click answers at once");
  });
});

test("MCP form: Enter in a field is stopped within the delay and passes after it; Escape still cancels", async () => {
  const { McpElicitationForm } = await import("../src/mcpElicitation/McpElicitationForm.tsx");
  const form = buildMcpElicitationForm({
    serverName: "booking",
    message: "Name?",
    requestedSchema: { type: "object", properties: { name: { type: "string", title: "Name", default: "Ada" } } },
  });
  await withDom(async (dom, render, container) => {
    const answers: unknown[] = [];
    await render(
      createElement(McpElicitationForm, { interactionId: "mcp-1", form, onRespond: (answer: unknown) => answers.push(answer) }),
    );
    const root = container.querySelector<HTMLElement>("[data-testid='mcp-elicitation-form']")!;
    const input = container.querySelector<HTMLInputElement>("input")!;
    assert.equal(root.getAttribute("data-approval-keys"), "paused");
    await act(async () => input.focus());
    // A prevented, stopped Enter never reaches the form (whose implicit submission answers).
    const reachedForm: string[] = [];
    container.querySelector("form")!.addEventListener("keydown", (event) => {
      reachedForm.push((event as KeyboardEvent).key);
    });
    const enter = () =>
      new dom.window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", code: "Enter" });
    const early = enter();
    await act(async () => {
      input.dispatchEvent(early);
      input.dispatchEvent(new dom.window.KeyboardEvent("keyup", { bubbles: true, key: "Enter", code: "Enter" }));
    });
    assert.equal(early.defaultPrevented, true);
    assert.deepEqual(reachedForm, []);
    await settle(AFTER_DELAY_MS);
    assert.equal(root.getAttribute("data-approval-keys"), "armed");
    const late = enter();
    await act(async () => {
      input.dispatchEvent(late);
    });
    assert.equal(late.defaultPrevented, false);
    assert.deepEqual(reachedForm, ["Enter"]);
    assert.deepEqual(answers, []);
  });
});

test("MCP form: Escape cancels at once even while disarmed", async () => {
  const { McpElicitationForm } = await import("../src/mcpElicitation/McpElicitationForm.tsx");
  const form = buildMcpElicitationForm({
    serverName: "booking",
    message: "Name?",
    requestedSchema: { type: "object", properties: { name: { type: "string" } } },
  });
  await withDom(async (dom, render, container) => {
    const answers: unknown[] = [];
    await render(
      createElement(McpElicitationForm, { interactionId: "mcp-2", form, onRespond: (answer: unknown) => answers.push(answer) }),
    );
    const root = container.querySelector<HTMLElement>("[data-testid='mcp-elicitation-form']")!;
    assert.equal(root.getAttribute("data-approval-keys"), "paused");
    await key(dom, container.querySelector("input")!, { key: "Escape", code: "Escape" });
    assert.deepEqual(answers, [{ action: "cancel" }]);
  });
});

test("permission panel: a held ⇧⌘Y that keeps repeating past the delay never answers", async () => {
  const { requestPermissionShortcut } = await import("../src/lib/permissionShortcuts.ts");
  await withDom(async (_dom, render, container) => {
    const answers: string[] = [];
    await renderPermissionPanel(render, container, answers);
    const started = Date.now();
    while (Date.now() - started < APPROVAL_KEYBOARD_ARMING_DELAY_MS + 400) {
      await act(async () => {
        requestPermissionShortcut({ taskId: "task-arming", action: "approve" });
      });
      await settle(60);
    }
    assert.equal(container.querySelector("[data-testid='permission-panel']")?.getAttribute("data-approval-keys"), "armed");
    assert.deepEqual(answers, [], "the repeats of a key held across activation never answer");
    await settle(APPROVAL_COMMAND_RELEASE_GAP_MS + 100);
    await act(async () => {
      requestPermissionShortcut({ taskId: "task-arming", action: "approve" });
    });
    assert.deepEqual(answers, ["once"], "a fresh press after release answers");
  });
});

test("permission panel: the key-up of a refused Space is cancelled so it cannot activate the button", async () => {
  await withDom(async (dom, render, container) => {
    const answers: string[] = [];
    await renderPermissionPanel(render, container, answers);
    const option = firstOption(container);
    const down = new dom.window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: " ", code: "Space" });
    await act(async () => {
      option.dispatchEvent(down);
    });
    assert.equal(down.defaultPrevented, true);
    // Released after the delay ended: the release still belongs to the refused press.
    await settle(AFTER_DELAY_MS);
    const up = new dom.window.KeyboardEvent("keyup", { bubbles: true, cancelable: true, key: " ", code: "Space" });
    await act(async () => {
      option.dispatchEvent(up);
    });
    assert.equal(up.defaultPrevented, true);
    // A later, fresh Space is not affected.
    const freshUp = new dom.window.KeyboardEvent("keyup", { bubbles: true, cancelable: true, key: " ", code: "Space" });
    await act(async () => {
      option.dispatchEvent(new dom.window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: " ", code: "Space" }));
      option.dispatchEvent(freshUp);
    });
    assert.equal(freshUp.defaultPrevented, false);
  });
});

test("paused state is announced in a polite live region on every guarded surface", async () => {
  await withDom(async (_dom, render, container) => {
    const answers: string[] = [];
    await renderPermissionPanel(render, container, answers);
    const hint = container.querySelector("[data-testid='permission-panel'] [data-testid='approval-keys-paused-hint']")!;
    assert.equal(hint.getAttribute("role"), "status");
    assert.equal(hint.getAttribute("aria-live"), "polite");
    assert.match(hint.textContent ?? "", /Keys are paused for a moment/u);
    await settle(AFTER_DELAY_MS);
    assert.doesNotMatch(hint.textContent ?? "", /Keys are paused/u);
  });
  const { McpElicitationForm } = await import("../src/mcpElicitation/McpElicitationForm.tsx");
  const { ApprovalKeyGuard } = await import("../src/ApprovalKeyGuard.tsx");
  const form = buildMcpElicitationForm({ serverName: "s", message: "m", requestedSchema: { type: "object", properties: { a: { type: "string" } } } });
  await withDom(async (_dom, render, container) => {
    await render(
      createElement("div", null,
        createElement(McpElicitationForm, { interactionId: "live-1", form, onRespond: () => undefined }),
        createElement(ApprovalKeyGuard, { resetKey: "live-2" }, createElement("button", { type: "button" }, "Allow once")),
      ),
    );
    const hints = [...container.querySelectorAll("[data-testid='approval-keys-paused-hint']")];
    assert.equal(hints.length, 2);
    for (const hint of hints) {
      assert.equal(hint.getAttribute("role"), "status");
      assert.equal(hint.getAttribute("aria-live"), "polite");
      assert.match(hint.textContent ?? "", /Keys are paused for a moment/u);
    }
  });
});

test("room tool approvals are guarded per request through ApprovalKeyGuard", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/rooms/RoomDetail.tsx", import.meta.url), "utf8");
  assert.match(source, /<ApprovalKeyGuard\s+key=\{`\$\{approval\.operationId\}:\$\{approval\.requestId\}`\}\s+resetKey=\{`\$\{approval\.operationId\}:\$\{approval\.requestId\}`\}/u);
  const { ApprovalKeyGuard } = await import("../src/ApprovalKeyGuard.tsx");
  await withDom(async (dom, render, container) => {
    const answers: string[] = [];
    await render(
      createElement(
        ApprovalKeyGuard,
        { resetKey: "op:req", role: "alertdialog", "data-testid": "room-approval" },
        createElement("button", { type: "button", onClick: () => answers.push("allow"), onKeyDown: (event: { key: string }) => event.key === "Enter" && answers.push("allow-key") }, "Allow once"),
      ),
    );
    const allow = container.querySelector("button")!;
    await key(dom, allow, { key: "Enter", code: "Enter" });
    assert.deepEqual(answers, []);
    await click(dom, allow);
    assert.deepEqual(answers, ["allow"], "a click is immediate");
    await key(dom, allow, { key: "Enter", code: "Enter" });
    assert.deepEqual(answers, ["allow", "allow-key"], "the click armed the keys");
  });
});
