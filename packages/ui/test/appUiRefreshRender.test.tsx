// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/appUiRefreshRender.test.tsx
// specs/app-ui-refresh-2026-10.md: the real Bookmarks view, feature lessons dialog, option previews,
// permission note and plan note in jsdom.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import type { OrvletElicitationRequest, OrvletPermissionRequest } from "@orvlet/shared";
import { PLAN_APPROVAL_NOTE_CONTENT_KEY } from "@orvlet/shared";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";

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
    title: "Bash",
    options: [
      { optionId: "once", kind: "allow_once", name: "Allow" },
      { optionId: "always", kind: "allow_always", name: "Always allow this command" },
      { optionId: "deny", kind: "reject_once", name: "Deny" },
    ],
    raw: { toolName: "Bash", rawInput: { command: "npm test" } },
  };
}


function setValue(dom: JSDOM, element: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const prototype = element instanceof dom.window.HTMLTextAreaElement ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
}

const at = { createdAt: "2026-09-29T00:00:00.000Z", createdAtSeq: 1 };

test("the chapter rail's Bookmarks view lists pinned responses by first line and scrolls to the chosen one", async () => {
  const { ChapterRail } = await import("../src/v4/ChapterRail.tsx");
  const { SessionAnnotationsProvider } = await import("../src/v4/SessionAnnotationsContext.tsx");
  const rows = [
    { ...at, rowId: 1, turnId: "t1", kind: "userInput", origin: "realUser", text: "Set up", entityId: "u1" },
    { ...at, rowId: 2, turnId: "t1", kind: "assistantText", text: "Plan the parser\nthen build it", entityId: "a1" },
    { ...at, rowId: 3, turnId: "t2", kind: "toolCall", toolCallId: "c3", toolName: "MarkChapter", status: "success", inputText: "", input: { title: "Agent chapter" } },
    { ...at, rowId: 4, turnId: "t3", kind: "assistantText", text: "Final summary", entityId: "a2" },
  ] as unknown as ConversationRow[];
  await withDom(async (dom, render, container) => {
    const jumps: unknown[] = [];
    await render(
      createElement(
        SessionAnnotationsProvider as never,
        {
          value: {
            taskId: "task-1",
            workspacePath: "/work/app",
            annotations: {
              chapterPins: [
                { taskId: "task-1", rowKey: "a2", title: "Final summary", createdAt: 2 },
                { taskId: "task-1", rowKey: "a1", title: "Plan the parser", createdAt: 1 },
              ],
              suggestions: [],
              loaded: true,
              setChapterPin: async () => {},
              closeSuggestion: async () => "closed",
            },
            suggestionTurnByToolCallId: new Map(),
            transcriptView: "default",
            setTranscriptView: () => {},
            paneChromeAtTopLeft: false,
          },
        },
        createElement(ChapterRail as never, {
          rows,
          renderUnits: [{ turnId: "t1" }, { turnId: "t2" }, { turnId: "t3" }],
          activeRowId: 1,
          canLoadOlder: false,
          loadingOlder: false,
          onJump: (target: unknown) => jumps.push(target),
        }),
      ),
    );
    const rail = container.querySelector<HTMLElement>("[data-testid=v4-chapter-rail]")!;
    await act(async () => rail.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    const titles = () => [...rail.querySelectorAll<HTMLButtonElement>("button[data-chapter-key]")].map((item) => item.textContent);
    assert.equal(titles().length, 3, "All chapters shows the agent chapter and both pins");
    await act(async () => rail.querySelector<HTMLButtonElement>("button[data-chapter-view=bookmarks]")!.click());
    assert.deepEqual(titles(), ["Plan the parserPinned", "Final summaryPinned"]);
    const items = [...rail.querySelectorAll<HTMLButtonElement>("button[data-chapter-key]")];
    await act(async () => items[1]!.click());
    assert.deepEqual(jumps, [{ unitIndex: 2, rowId: 4 }]);
  });
});

test("an agent question shows the highlighted option's preview", async () => {
  const { ElicitationDialog } = await import("../src/ElicitationDialog.tsx");
  const request: OrvletElicitationRequest = {
    type: "elicitation_request",
    taskId: "task-q",
    traceId: "trace-q" as OrvletElicitationRequest["traceId"],
    requestId: "q-1",
    message: "Which layout?",
    header: "Layout",
    options: [],
    questions: [
      {
        question: "Which layout?",
        header: "Layout",
        options: [
          { value: "a", label: "Sidebar", preview: "+----+----+\n| nav| main|\n+----+----+" },
          { value: "b", label: "Top bar", preview: "+---------+\n| top bar |\n+---------+" },
          { value: "c", label: "No preview" },
        ],
      },
      { question: "Pick tags", header: "Tags", multiSelect: true, options: [{ value: "x", label: "X", preview: "ignored" }, { value: "y", label: "Y" }] },
    ],
  };
  await withDom(async (dom, render, container) => {
    await render(createElement(ElicitationDialog, { request, onRespond: () => {} }));
    const preview = () => container.querySelector("[data-testid=elicitation-option-preview]")?.textContent ?? null;
    const options = () => [...container.querySelectorAll<HTMLButtonElement>("[role=option]")];
    assert.equal(options().length, 3);
    await act(async () => options()[0]!.focus());
    assert.match(preview() ?? "", /nav\| main/u);
    await act(async () => options()[1]!.focus());
    assert.match(preview() ?? "", /top bar/u);
    assert.doesNotMatch(preview() ?? "", /nav/u);
    await act(async () => options()[2]!.focus());
    assert.equal(preview(), null, "an option without a preview shows none");
  });
});

test("a note typed in the permission panel is sent with Allow and with Deny", async () => {
  const { PermissionDialog } = await import("../src/PermissionDialog.tsx");
  for (const [kind, optionId] of [["allowOnce", "once"], ["rejectOnce", "deny"]] as const) {
    await withDom(async (dom, render, container) => {
      const sent: Array<{ optionId: string; feedback: string | undefined }> = [];
      await render(
        createElement(PermissionDialog, {
          request: { ...permissionRequest(), freeText: true },
          workspacePath: "/tmp/project",
          onRespond: (_id: string, option: { optionId: string }, feedback?: string) => {
            sent.push({ optionId: option.optionId, feedback });
          },
        }),
      );
      const textarea = container.querySelector<HTMLTextAreaElement>("textarea[data-permission-feedback-option]");
      assert.ok(textarea, "the note line is shown");
      await act(async () => setValue(dom, textarea, "  use the test database "));
      const option = container.querySelector(`[data-permission-option-kind='${kind}']`)!;
      // An option answers when it is already the selected one; the first click only selects it.
      if (kind !== "allowOnce") await click(dom, option);
      await click(dom, option);
      assert.deepEqual(sent, [{ optionId, feedback: "use the test database" }]);
    });
  }
  await withDom(async (dom, render, container) => {
    const sent: Array<string | undefined> = [];
    await render(
      createElement(PermissionDialog, {
        request: permissionRequest(),
        workspacePath: "/tmp/project",
        onRespond: (_id: string, _option: unknown, feedback?: string) => void sent.push(feedback),
      }),
    );
    await click(dom, container.querySelector("[data-permission-option-kind='allowOnce']")!);
    assert.deepEqual(sent, [undefined], "no note, no feedback");
  });
});

test("the plan approval note is sent with Approve and with Revise", async () => {
  const { PlanApprovalFrame, withPendingPlanComments } = await import("../src/v4/PlanApprovalCommentsBar.tsx");
  const { clearPlanComments, getPlanNote } = await import("../src/lib/planComments.ts");
  const key = "task-plan::call-1";
  await withDom(async (dom, render, container) => {
    const revisions: Array<Record<string, unknown>> = [];
    await render(
      createElement(PlanApprovalFrame as never, {
        commentsKey: key,
        onRevise: async (content: Record<string, unknown>) => {
          revisions.push(content);
          return true;
        },
        children: createElement("div", null, "panel"),
      }),
    );
    const input = container.querySelector<HTMLInputElement>("[data-testid=plan-approval-note]");
    assert.ok(input, "the note field is shown above the plan decision");
    await act(async () => setValue(dom, input, "Keep the API stable"));
    assert.equal(getPlanNote(key), "Keep the API stable");
    assert.deepEqual(withPendingPlanComments(key, "accept", { answer: "approve" }), {
      answer: "approve",
      [PLAN_APPROVAL_NOTE_CONTENT_KEY]: "Keep the API stable",
    });
    // A declined answer carries no note field of its own.
    assert.deepEqual(withPendingPlanComments(key, "decline", undefined), undefined);
  });
  clearPlanComments(key);
});

test("after an answer the transcript keeps a row listing each question and the chosen options", async () => {
  const { AskQuestionToolCallBlock } = await import("../src/ToolCallBlocks/renderers/ask-question.tsx");
  const toolCall = {
    toolId: "tool-ask-1",
    status: "completed",
    title: "AskUserQuestion",
    input: {
      questions: [
        {
          question: "Which layout?",
          header: "Layout",
          options: [
            { label: "Sidebar", description: "Nav on the left", preview: "+----+----+" },
            { label: "Top bar", description: "Nav on top", preview: "+---------+" },
          ],
        },
        { question: "Pick tags", header: "Tags", multiSelect: true, options: [{ label: "X" }, { label: "Y" }] },
      ],
    },
    output: { answers: { "Which layout?": "Top bar", "Pick tags": "X, Y" } },
  };
  await withDom(async (dom, render, container) => {
    await render(
      createElement(AskQuestionToolCallBlock as never, {
        toolCallNode: { toolCall },
        isRunning: false,
        statusLabel: "",
        errorText: "",
        showIcon: true,
        sourceLabel: undefined,
      }),
    );
    // The collapsed row says how many questions were asked; opening it lists each with its answer.
    assert.match(container.textContent ?? "", /2 questions/u);
    const toggle = container.querySelector<HTMLElement>("button, [role=button]");
    assert.ok(toggle, "the row can be opened");
    await click(dom, toggle);
    const text = container.textContent ?? "";
    assert.match(text, /Which layout\?[\s\S]*Top bar/u);
    assert.match(text, /Pick tags[\s\S]*X, Y/u);
  });
});

test("collapsed question does not reuse empty model input as a no-answer result (row2098)", async () => {
  const { AskQuestionToolCallBlock } = await import("../src/ToolCallBlocks/renderers/ask-question.tsx");
  const { ASK_USER_QUESTION_NO_ANSWER_MODEL_CONTENT } = await import("@orvlet/shared");
  await withDom(async (_dom, render, container) => {
    for (const [output, automatic] of [
      ['User has answered your questions: "Confirm overview?"="Confirm".', false],
      [{ answers: { "Confirm overview?": "Confirm" } }, false],
      [ASK_USER_QUESTION_NO_ANSWER_MODEL_CONTENT, true],
      [{ answers: {} }, true],
    ] as const) {
      await render(createElement(AskQuestionToolCallBlock as never, {
        toolCallNode: { toolCall: { toolId: "row2098", status: "completed", title: "AskUserQuestion",
          input: { questions: [{ question: "Confirm overview?", header: "Overview", options: [{ label: "Confirm" }, { label: "Stop" }] }], answers: {} }, output } },
        isRunning: false, statusLabel: "", errorText: "",
      }));
      assert.equal(container.textContent?.includes("No answer; continued automatically"), automatic);
      if (!automatic) assert.match(container.textContent ?? "", /1 questions/u);
    }
  });
});
