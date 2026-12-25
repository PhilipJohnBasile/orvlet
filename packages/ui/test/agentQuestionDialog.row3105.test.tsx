import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import { buildMcpElicitationForm } from "@orvlet/shared/mcp-elicitation";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { McpElicitationInteraction } from "../src/mcpElicitation/McpElicitationInteraction.js";

const document = testDom.window.document;
const form = buildMcpElicitationForm({ serverName: "Question peer", source: "agent",
  presentation: "askUserQuestion", message: "Choose carefully", requestedSchema: {
    type: "object", properties: { q1: { type: "string", title: "Which approach?", enum: ["Strict", "Flexible"] } }, required: ["q1"],
  } });

test("extension uses native questions, dismiss/reopen sends nothing, offered answer resolves once", async (t) => {
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => { await act(async () => root.unmount()); });
  const answers: unknown[] = [];
  await act(async () => root.render(<OrvletIntlProvider><PlatformProvider platform={{} as IPlatformService}>
    <McpElicitationInteraction interactionId="extension-question" form={form} urlRequest={undefined}
      resolve={async (_id, answer) => { answers.push(answer); return true; }} />
  </PlatformProvider></OrvletIntlProvider>));
  assert.ok(document.querySelector('[data-testid="acp-question-dialog"]'));
  assert.ok(document.querySelector('[role="listbox"]'), "the shared native question options render");
  assert.equal(document.querySelector('textarea'), null, "a choice-only extension has no custom answer");
  assert.equal(document.querySelector('[data-testid="elicitation-attach-files"]'), null);
  const dismiss = [...document.querySelectorAll('button')].find((node) => node.textContent?.trim() === "Dismiss");
  assert.ok(dismiss);
  await act(async () => dismiss.click());
  assert.deepEqual(answers, []);
  const reopen = document.querySelector<HTMLButtonElement>('[data-testid="acp-elicitation-reopen"]');
  assert.ok(reopen);
  await act(async () => reopen.click());
  const strict = [...document.querySelectorAll('button')].find((node) => node.textContent?.includes("Strict"));
  assert.ok(strict);
  await act(async () => strict.click());
  const submit = [...document.querySelectorAll('button')].find((node) => node.textContent?.trim() === "Submit");
  if (answers.length === 0) { assert.ok(submit); await act(async () => submit.click()); }
  assert.deepEqual(answers, [{ action: "accept", content: { q1: "Strict" } }]);
});

test("retained extension question renders native panel but cannot answer before reissue", async (t) => {
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => { await act(async () => root.unmount()); });
  const answers: unknown[] = [];
  await act(async () => root.render(<OrvletIntlProvider><PlatformProvider platform={{} as IPlatformService}>
    <McpElicitationInteraction interactionId="retained-question" form={{ ...form, recovery: "awaiting-reissue" }} urlRequest={undefined}
      resolve={async (_id, answer) => { answers.push(answer); return true; }} />
  </PlatformProvider></OrvletIntlProvider>));
  const fieldset = document.querySelector<HTMLFieldSetElement>('[data-testid="acp-question-dialog"]');
  assert.equal(fieldset?.disabled, true);
  const strict = [...document.querySelectorAll('button')].find((node) => node.textContent?.includes("Strict"));
  assert.ok(strict);
  await act(async () => strict.click());
  assert.deepEqual(answers, []);
});
