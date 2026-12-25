// Row 3142 mounted regressions: attached answer files and pasted images stay per question, an
// unresolved upload blocks submission, a rejected store keeps the draft with Remove/Retry, the
// per-question limit is atomic across same-turn picks, composer size limits apply, choice-only MCP
// forms and plan approval have no attachment control, and a stale completion cannot return after
// removal or question replacement.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import type { ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, OrvletElicitationRequest } from "@orvlet/shared";
import type { PendingInteraction } from "@orvlet/shared/orvlet-protocol-v4";
import { buildMcpElicitationForm } from "@orvlet/shared/mcp-elicitation";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ElicitationDialog } from "../src/ElicitationDialog.js";
import { renderMcpElicitationInteraction } from "../src/mcpElicitation/McpElicitationInteraction.js";
import {
  appendAttachmentPaths,
  elicitationAttachmentSubmitBlocker,
  MAX_ELICITATION_ATTACHMENTS,
} from "../src/lib/elicitationAttachments.js";
import type { ElicitationAnswerAttachment } from "../src/store/orvletSessionStoreTypes.js";

const document = testDom.window.document;
const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const flush = () => act(async () => { await sleep(10); });

interface ResponseRecord {
  requestId: string;
  action: string;
  content?: Record<string, unknown>;
}

function responseAnswers(responses: readonly ResponseRecord[]): Record<string, string> {
  const answers = responses[0]?.content?.answers;
  assert.ok(answers && typeof answers === "object", "the admitted answer map exists");
  return answers as Record<string, string>;
}

interface PlatformHarness {
  platform: IPlatformService;
  paths: WeakMap<File, string>;
  tempCalls: Array<{ filename?: string; mimeType?: string; base64?: string }>;
  setTemp: (run: (payload: { filename?: string; mimeType?: string; base64?: string }) => Promise<unknown>) => void;
}

function makePlatform(): PlatformHarness {
  const paths = new WeakMap<File, string>();
  const tempCalls: PlatformHarness["tempCalls"] = [];
  let temp: (payload: { filename?: string; mimeType?: string; base64?: string }) => Promise<unknown> = async (payload) => ({
    filename: payload.filename ?? "pasted-file",
    localPath: `/stored/${payload.filename ?? "pasted-file"}`,
    mimeType: payload.mimeType ?? "application/octet-stream",
    sizeBytes: 1,
  });
  const platform = {
    getPathForFile: (file: unknown) => paths.get(file as File) ?? null,
    createTempTextAttachment: (payload: { filename?: string; mimeType?: string; base64?: string }) => {
      tempCalls.push(payload);
      return temp(payload);
    },
  } as unknown as IPlatformService;
  return { platform, paths, tempCalls, setTemp: (run) => { temp = run; } };
}

function questionRequest(
  requestId: string,
  questions: Array<{ question: string; header: string; options?: Array<{ value: string; label: string }>; multiSelect?: boolean }>,
): OrvletElicitationRequest {
  return {
    type: "elicitation_request",
    taskId: "task-3142",
    traceId: "trace-3142" as OrvletElicitationRequest["traceId"],
    requestId,
    message: questions[0]?.question ?? "Question",
    header: questions[0]?.header,
    options: questions[0]?.options ?? [],
    questions: questions.map((item) => ({
      question: item.question,
      header: item.header,
      options: item.options ?? [],
      ...(item.multiSelect ? { multiSelect: true } : {}),
    })),
  };
}

async function mount(
  t: test.TestContext,
  request: OrvletElicitationRequest,
  platform: IPlatformService,
) {
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  t.after(async () => { await act(async () => root.unmount()); });
  const responses: ResponseRecord[] = [];
  const render = async (next: OrvletElicitationRequest) => {
    await act(async () => {
      const element = (
        <OrvletIntlProvider>
          <PlatformProvider platform={platform}>
            <ElicitationDialog
              request={next}
              onRespond={(requestId, action, content) => responses.push({ requestId, action, content })}
            />
          </PlatformProvider>
        </OrvletIntlProvider>
      );
      root.render(element);
    });
    await flush();
  };
  await render(request);
  return { container, responses, render };
}

async function renderElement(t: test.TestContext, element: ReactElement | null) {
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  t.after(async () => { await act(async () => root.unmount()); });
  if (!element) throw new Error("element is required");
  await act(async () => { root.render(<OrvletIntlProvider>{element}</OrvletIntlProvider>); });
  await flush();
  return container;
}

function findButton(label: string): HTMLButtonElement {
  const button = [...document.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === label);
  assert.ok(button, `button ${label}`);
  return button;
}

async function clickButton(label: string) {
  await act(async () => { findButton(label).click(); });
  await flush();
}

async function clickTestId(testId: string) {
  const element = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  assert.ok(element, testId);
  await act(async () => { element.click(); });
  await flush();
}

async function setAnswer(value: string) {
  const textarea = document.querySelector<HTMLTextAreaElement>('textarea[placeholder="Enter your answer..."]');
  assert.ok(textarea, "the custom answer textarea");
  const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    textarea.focus();
    setter.call(textarea, value);
    textarea.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
  await flush();
  assert.equal(textarea.value, value, "the answer textarea kept the typed value");
}

async function pickFiles(input: HTMLInputElement, files: File[]) {
  Object.defineProperty(input, "files", { configurable: true, value: files });
  await act(async () => {
    input.dispatchEvent(new testDom.window.Event("change", { bubbles: true }));
    await sleep(0);
  });
  await flush();
}

async function pasteFiles(files: File[]) {
  const textarea = document.querySelector<HTMLTextAreaElement>('textarea[placeholder="Enter your answer..."]');
  assert.ok(textarea, "the custom answer textarea");
  await act(async () => {
    const event = new testDom.window.Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { files } });
    textarea.dispatchEvent(event);
    await sleep(0);
  });
  await flush();
}

const attachmentRows = () => [...document.querySelectorAll<HTMLElement>('[data-testid="elicitation-attachment"]')];
const attachmentNames = () => attachmentRows().map((row) => row.querySelector("span")?.textContent ?? "");

async function waitFor(check: () => boolean | Promise<boolean>, label: string, timeout = 5_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    await flush();
    if (await check()) return;
  }
  assert.fail(`timed out waiting for ${label}`);
}

const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

test("row 3142 helper: a submit blocker reports uploading before failed", () => {
  const uploading: ElicitationAnswerAttachment = { id: "a", filename: "a.png", localPath: "", state: "uploading" };
  const failed: ElicitationAnswerAttachment = { id: "b", filename: "b.png", localPath: "", state: "failed", error: "no space" };
  assert.equal(elicitationAttachmentSubmitBlocker({}), null);
  assert.equal(elicitationAttachmentSubmitBlocker({ q1: { attachments: [failed] } }), "failed");
  assert.equal(elicitationAttachmentSubmitBlocker({ q1: { attachments: [failed, uploading] } }), "uploading");
  assert.equal(
    appendAttachmentPaths("answer", [
      { id: "a", filename: "a.log", localPath: "/picked/a.log", state: "ready" },
      failed,
    ]),
    "answer\n\nAttached files:\n- /picked/a.log",
  );
});

test("row 3142: a picked file and a pasted image stay with their own question and reach the answer", async (t) => {
  const harness = makePlatform();
  const picked = new File(["ROW3142 picked bytes\n"], "row3142-server.log", { type: "text/plain" });
  const pasted = new File([PNG_BYTES as BlobPart], "row3142-paste.png", { type: "image/png" });
  harness.paths.set(picked, "/picked/row3142-server.log");
  const request = questionRequest("r-3142-per-question", [
    { question: "Which log should the agent read?", header: "Log", options: [{ value: "server", label: "Server log" }] },
    { question: "Which screenshot belongs to it?", header: "Image", options: [{ value: "none", label: "No screenshot" }] },
  ]);
  const { responses } = await mount(t, request, harness.platform);

  assert.ok(document.querySelector('[data-testid="elicitation-attach-files"]'), "custom answer shows Attach files");
  await pickFiles(document.querySelector<HTMLInputElement>('[data-testid="elicitation-attach-input"]')!, [picked]);
  await waitFor(() => attachmentRows().length === 1 && attachmentRows()[0]?.getAttribute("data-state") === "ready", "picked file ready");
  assert.deepEqual(attachmentNames(), ["row3142-server.log"]);

  await setAnswer("ROW3142 FIRST ANSWER");
  await clickButton("Continue");
  await waitFor(() => document.body.textContent?.includes("Which screenshot belongs to it?") === true, "second question");
  assert.equal(attachmentRows().length, 0, "the first question's file is not shown on the second");

  await pasteFiles([pasted]);
  await waitFor(() => attachmentRows().length === 1 && attachmentRows()[0]?.getAttribute("data-state") === "ready", "pasted image ready");
  assert.deepEqual(attachmentNames(), ["row3142-paste.png"]);
  assert.equal(harness.tempCalls.length, 1, "a pasted image without a host path is stored");
  assert.equal(harness.tempCalls[0]?.mimeType, "image/png");
  assert.deepEqual(Buffer.from(harness.tempCalls[0]?.base64 ?? "", "base64"), Buffer.from(PNG_BYTES));
  const pastedPath = `/stored/${harness.tempCalls[0]?.filename}`;

  await act(async () => {
    document.querySelector<HTMLButtonElement>('button[aria-label="Previous question"]')!.click();
  });
  await flush();
  assert.deepEqual(attachmentNames(), ["row3142-server.log"], "going back shows only the first question's file");
  await act(async () => {
    document.querySelector<HTMLButtonElement>('button[aria-label="Next question"]')!.click();
  });
  await flush();
  assert.deepEqual(attachmentNames(), ["row3142-paste.png"], "going forward shows only the second question's file");

  await setAnswer("ROW3142 SECOND ANSWER");
  await clickButton("Submit");
  assert.equal(responses.length, 1);
  const answers = responses[0]?.content?.answers as Record<string, string>;
  assert.match(answers["Which log should the agent read?"]!, /ROW3142 FIRST ANSWER/u);
  assert.match(answers["Which log should the agent read?"]!, /\/picked\/row3142-server\.log/u);
  assert.doesNotMatch(answers["Which log should the agent read?"]!, /row3142-paste\.png|Attached files:\n- \/stored/u);
  assert.match(answers["Which screenshot belongs to it?"]!, /ROW3142 SECOND ANSWER/u);
  assert.match(answers["Which screenshot belongs to it?"]!, new RegExp(pastedPath.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  assert.doesNotMatch(answers["Which screenshot belongs to it?"]!, /row3142-server\.log/u);
  assert.match(String(responses[0]?.content?.answer_0), /\/picked\/row3142-server\.log/u);
  assert.match(String(responses[0]?.content?.answer_1), /row3142-paste\.png/u);
});

test("row 3142: a ready attachment alone is an answer, not replaced by the focused option", async (t) => {
  const harness = makePlatform();
  const picked = new File(["ROW3142 attachment-only bytes\n"], "row3142-only.log", { type: "text/plain" });
  harness.paths.set(picked, "/picked/row3142-only.log");
  const request = questionRequest("r-3142-attachment-only", [
    { question: "Attach a file or choose the preset?", header: "Only", options: [{ value: "preset", label: "Preset" }] },
  ]);
  const { responses } = await mount(t, request, harness.platform);
  await pickFiles(document.querySelector<HTMLInputElement>('[data-testid="elicitation-attach-input"]')!, [picked]);
  await waitFor(() => attachmentRows()[0]?.getAttribute("data-state") === "ready", "attachment-only row ready");
  // Focusing the option used to make an empty custom answer auto-select it and drop the file.
  await act(async () => {
    document.querySelector<HTMLButtonElement>('[role="option"]')!.focus();
  });
  await flush();
  await clickButton("Submit");
  assert.equal(responses.length, 1);
  const answer = responseAnswers(responses)["Attach a file or choose the preset?"]!;
  assert.match(answer, /Attached files:\n- \/picked\/row3142-only\.log/u);
  assert.doesNotMatch(answer, /preset/u);
});

test("row 3142: an unresolved store blocks submission and the answer sends after it settles", async (t) => {
  const harness = makePlatform();
  let resolveStore: ((value: unknown) => void) | undefined;
  harness.setTemp(() => new Promise((resolve) => { resolveStore = resolve; }));
  const request = questionRequest("r-3142-wait", [
    { question: "Wait for the image?", header: "Wait", options: [{ value: "yes", label: "Yes" }] },
  ]);
  const { responses } = await mount(t, request, harness.platform);
  const pasted = new File([PNG_BYTES as BlobPart], "row3142-wait.png", { type: "image/png" });
  await pasteFiles([pasted]);
  await waitFor(() => attachmentRows()[0]?.getAttribute("data-state") === "uploading" && typeof resolveStore === "function", "uploading row");
  await setAnswer("ROW3142 WAIT ANSWER");
  await clickButton("Submit");
  assert.equal(responses.length, 0, "an uploading file blocks the submit");
  assert.equal(attachmentRows()[0]?.getAttribute("data-state"), "uploading");
  assert.equal(document.querySelector<HTMLTextAreaElement>('textarea[placeholder="Enter your answer..."]')!.value, "ROW3142 WAIT ANSWER", "the draft stays");

  resolveStore?.({
    filename: "row3142-wait.png",
    localPath: "/stored/row3142-wait.png",
    mimeType: "image/png",
    sizeBytes: PNG_BYTES.length,
  });
  await waitFor(() => attachmentRows()[0]?.getAttribute("data-state") === "ready", "upload settles");
  await clickButton("Submit");
  assert.equal(responses.length, 1);
  const answers = responses[0]?.content?.answers as Record<string, string>;
  assert.match(answers["Wait for the image?"]!, /ROW3142 WAIT ANSWER/u);
  assert.match(answers["Wait for the image?"]!, /\/stored\/row3142-wait\.png/u);
});

test("row 3142: a rejected store preserves the draft and Retry or Remove is explicit", async (t) => {
  const harness = makePlatform();
  let attempts = 0;
  harness.setTemp(async (payload) => {
    attempts += 1;
    if (attempts === 1) throw new Error("Disk is full.");
    return { filename: payload.filename, localPath: "/stored/row3142-retry.png", mimeType: payload.mimeType ?? "image/png", sizeBytes: 1 };
  });
  const request = questionRequest("r-3142-retry", [
    { question: "Retry the image?", header: "Retry", options: [{ value: "yes", label: "Yes" }] },
  ]);
  const { responses } = await mount(t, request, harness.platform);
  await pasteFiles([new File([PNG_BYTES as BlobPart], "row3142-retry.png", { type: "image/png" })]);
  await waitFor(() => attachmentRows()[0]?.getAttribute("data-state") === "failed", "failed row");
  assert.match(attachmentRows()[0]?.textContent ?? "", /Disk is full\./u);
  assert.ok(document.querySelector('[data-testid="elicitation-attachment-retry"]'), "Retry is offered while the source is retained");
  await setAnswer("ROW3142 RETRY ANSWER");
  await clickButton("Submit");
  assert.equal(responses.length, 0, "a failed file blocks the submit");
  assert.equal(document.querySelector<HTMLTextAreaElement>('textarea[placeholder="Enter your answer..."]')!.value, "ROW3142 RETRY ANSWER");

  await clickTestId("elicitation-attachment-retry");
  await waitFor(() => attachmentRows()[0]?.getAttribute("data-state") === "ready", "retry succeeds");
  assert.match(attachmentRows()[0]?.textContent ?? "", /Ready/u);
  await clickButton("Submit");
  assert.equal(responses.length, 1, "retry lets the same draft submit");
  assert.match(String(responseAnswers(responses)["Retry the image?"]), /\/stored\/row3142-retry\.png/u);
});

test("row 3142: Remove is an explicit way past a failed file", async (t) => {
  const harness = makePlatform();
  harness.setTemp(async () => { throw new Error("This computer cannot store attachments."); });
  const request = questionRequest("r-3142-remove", [
    { question: "Remove the image?", header: "Remove", options: [{ value: "yes", label: "Yes" }] },
  ]);
  const { responses } = await mount(t, request, harness.platform);
  await pasteFiles([new File([PNG_BYTES as BlobPart], "row3142-remove.png", { type: "image/png" })]);
  await waitFor(() => attachmentRows()[0]?.getAttribute("data-state") === "failed", "failed row");
  await setAnswer("ROW3142 REMOVE ANSWER");
  await clickButton("Submit");
  assert.equal(responses.length, 0);
  await clickTestId("elicitation-attachment-remove");
  await waitFor(() => attachmentRows().length === 0, "failed row removed");
  await clickButton("Submit");
  assert.equal(responses.length, 1);
  assert.equal(
    responseAnswers(responses)["Remove the image?"],
    "ROW3142 REMOVE ANSWER",
    "no failed path is silently carried into the answer",
  );
});

test("row 3142: the per-question 100 limit is atomic across same-turn picks", async (t) => {
  const harness = makePlatform();
  const request = questionRequest("r-3142-limit", [
    { question: "Pick many files?", header: "Many", options: [{ value: "yes", label: "Yes" }] },
  ]);
  const { responses } = await mount(t, request, harness.platform);
  const files = Array.from({ length: 120 }, (_, index) => {
    const file = new File([`bytes ${index}\n`], `note-${String(index).padStart(3, "0")}.txt`, { type: "text/plain" });
    harness.paths.set(file, `/picked/note-${String(index).padStart(3, "0")}.txt`);
    return file;
  });
  const input = document.querySelector<HTMLInputElement>('[data-testid="elicitation-attach-input"]')!;
  await act(async () => {
    Object.defineProperty(input, "files", { configurable: true, value: files.slice(0, 60) });
    input.dispatchEvent(new testDom.window.Event("change", { bubbles: true }));
    Object.defineProperty(input, "files", { configurable: true, value: files.slice(60) });
    input.dispatchEvent(new testDom.window.Event("change", { bubbles: true }));
    await sleep(0);
  });
  await waitFor(() => attachmentRows().length === MAX_ELICITATION_ATTACHMENTS, "100 attachments after two same-turn picks", 15_000);
  await waitFor(() => attachmentRows().every((row) => row.getAttribute("data-state") === "ready"), "all attachments ready", 15_000);
  assert.equal(new Set(attachmentNames()).size, MAX_ELICITATION_ATTACHMENTS);
  assert.equal(attachmentNames()[0], "note-000.txt");
  assert.equal(attachmentNames()[99], "note-099.txt");

  const extra = new File(["extra\n"], "note-extra.txt", { type: "text/plain" });
  harness.paths.set(extra, "/picked/note-extra.txt");
  await pickFiles(input, [extra]);
  assert.equal(attachmentRows().length, MAX_ELICITATION_ATTACHMENTS, "a later pick cannot pass 100");

  await setAnswer("ROW3142 LIMIT ANSWER");
  await clickButton("Submit");
  assert.equal(responses.length, 1);
  const answer = responseAnswers(responses)["Pick many files?"]!;
  assert.equal((answer.match(/^- \/picked\/note-\d{3}\.txt$/gmu) ?? []).length, MAX_ELICITATION_ATTACHMENTS);
  assert.doesNotMatch(answer, /note-extra/u);
});

test("row 3142: an oversize file uses the composer limit and must be removed before submit", async (t) => {
  const harness = makePlatform();
  const request = questionRequest("r-3142-size", [
    { question: "Take a huge file?", header: "Huge", options: [{ value: "yes", label: "Yes" }] },
  ]);
  const { responses } = await mount(t, request, harness.platform);
  const huge = new File([new Uint8Array(21 * 1024 * 1024)], "row3142-huge.bin", { type: "application/octet-stream" });
  await pickFiles(document.querySelector<HTMLInputElement>('[data-testid="elicitation-attach-input"]')!, [huge]);
  await waitFor(() => attachmentRows()[0]?.getAttribute("data-state") === "failed", "size refusal row");
  assert.match(attachmentRows()[0]?.textContent ?? "", /more than the 20 MB limit/u);
  assert.equal(harness.tempCalls.length, 0, "an oversize file never reaches storage");
  assert.equal(document.querySelector('[data-testid="elicitation-attachment-retry"]'), null, "there is no source to retry");
  await setAnswer("ROW3142 SIZE ANSWER");
  await clickButton("Submit");
  assert.equal(responses.length, 0);
  await clickTestId("elicitation-attachment-remove");
  await waitFor(() => attachmentRows().length === 0, "oversize row removed");
  await clickButton("Submit");
  assert.equal(responses.length, 1);
  assert.equal(responseAnswers(responses)["Take a huge file?"], "ROW3142 SIZE ANSWER");
});

test("row 3142: a genuine choice-only MCP form is rendered without any attachment control", async (t) => {
  const form = buildMcpElicitationForm({
    serverName: "booking",
    message: "Choose a seating area.",
    requestedSchema: {
      type: "object",
      properties: { seating: { type: "string", title: "Seating", enum: ["inside", "terrace"], enumNames: ["Inside", "Terrace"] } },
      required: ["seating"],
    },
  });
  const pending = {
    interactionId: "mcp-row3142",
    kind: "userInput",
    anchorRowId: null,
    createdAt: 1,
    payload: { kind: "userInput", prompt: "Choose a seating area.", freeText: false, toolName: "McpElicitation", traceId: "t", mcpElicitation: form },
  } as unknown as PendingInteraction;
  const element = renderMcpElicitationInteraction(pending, async () => true);
  assert.ok(element, "the MCP branch renders its own form");
  await renderElement(t, element);
  assert.ok(document.querySelector('[data-testid="mcp-elicitation-form"]'), "the MCP form is mounted");
  assert.ok(document.body.textContent?.includes("Seating"), "the choice field is rendered");
  assert.equal(document.querySelectorAll('input[type="radio"]').length, 2, "the form shows exactly the two choices");
  assert.equal(document.querySelectorAll('input[type="file"]').length, 0, "there is no file input");
  assert.equal(document.querySelectorAll("textarea").length, 0, "there is no custom answer box");
  assert.equal(document.querySelector('[data-testid="elicitation-attach-files"]'), null);
  assert.doesNotMatch(document.body.textContent ?? "", /Attach files/u);
});

test("row 3142: plan approval shows no attachment control and paste adds nothing", async (t) => {
  const harness = makePlatform();
  const request: OrvletElicitationRequest = {
    type: "elicitation_request",
    taskId: "task-3142-plan",
    traceId: "trace-3142-plan" as OrvletElicitationRequest["traceId"],
    requestId: "r-3142-plan",
    message: "Approve the plan?",
    options: [
      { label: "Approve", value: "approve" },
      { label: "Keep planning", value: "reject" },
    ],
    schema: { interaction: "plan_approval", toolName: "ExitPlanMode" },
  };
  const { responses } = await mount(t, request, harness.platform);
  assert.equal(document.querySelector('[data-testid="elicitation-attach-files"]'), null);
  assert.doesNotMatch(document.body.textContent ?? "", /Attach files/u);
  await pasteFiles([new File([PNG_BYTES as BlobPart], "row3142-plan.png", { type: "image/png" })]);
  assert.equal(attachmentRows().length, 0, "plan approval pastes no answer attachment");
  assert.equal(harness.tempCalls.length, 0);
  assert.equal(responses.length, 0);
});

test("row 3142: a replaced question cannot revive a stale upload, and Remove fences a late completion", async (t) => {
  const harness = makePlatform();
  const resolvers: Array<(value: unknown) => void> = [];
  harness.setTemp(() => new Promise((resolve) => { resolvers.push(resolve); }));
  const first = questionRequest("r-3142-replace", [
    { question: "Old first question?", header: "Old", options: [{ value: "yes", label: "Yes" }] },
    { question: "Old second question?", header: "Old", options: [{ value: "yes", label: "Yes" }] },
  ]);
  const { responses, render } = await mount(t, first, harness.platform);
  await pasteFiles([new File([PNG_BYTES as BlobPart], "row3142-stale.png", { type: "image/png" })]);
  await waitFor(
    () => attachmentRows()[0]?.getAttribute("data-state") === "uploading" && resolvers.length === 1,
    "stale upload in flight",
  );

  const replacement = questionRequest("r-3142-replace", [
    { question: "Replacement question?", header: "New", options: [{ value: "yes", label: "Yes" }] },
  ]);
  await render(replacement);
  await waitFor(() => attachmentRows().length === 0, "old question draft removed");
  resolvers[0]?.({
    filename: "row3142-stale.png",
    localPath: "/stored/row3142-stale.png",
    mimeType: "image/png",
    sizeBytes: 1,
  });
  await flush();
  assert.equal(attachmentRows().length, 0, "the late completion does not reappear");
  assert.doesNotMatch(document.body.textContent ?? "", /row3142-stale\.png/u);

  await pasteFiles([new File([PNG_BYTES as BlobPart], "row3142-removed.png", { type: "image/png" })]);
  await waitFor(
    () => attachmentRows()[0]?.getAttribute("data-state") === "uploading" && resolvers.length === 2,
    "second upload in flight",
  );
  await clickTestId("elicitation-attachment-remove");
  await waitFor(() => attachmentRows().length === 0, "pending row removed");
  resolvers[1]?.({
    filename: "row3142-removed.png",
    localPath: "/stored/row3142-removed.png",
    mimeType: "image/png",
    sizeBytes: 1,
  });
  await flush();
  assert.equal(attachmentRows().length, 0, "a completion after Remove does not reappear");

  await setAnswer("ROW3142 REPLACEMENT ANSWER");
  await clickButton("Submit");
  assert.equal(responses.length, 1);
  const answer = responseAnswers(responses)["Replacement question?"]!;
  assert.match(answer, /ROW3142 REPLACEMENT ANSWER/u);
  assert.doesNotMatch(answer, /Attached files|row3142-stale|row3142-removed/u);
});
