// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  ServerWorkflowWorkbench,
  type ServerWorkflowWorkbenchProps,
  type WorkflowRunDetail,
  type WorkflowWorkbenchSnapshot,
} from "../src/workflows/index.js";

const { window } = testDom;
const workspaceKey = "remote:a";
const otherWorkspace = "remote:b";
const workspacePath = "/same/path";
const job = { workspaceKey, id: "Review", version: 1 };
const run = { workspaceKey, id: "run-1", workflow: job.id, version: 1, startKey: "first" };
const signal = { workspaceKey, channel: "ready", signalKey: "signal-1", expiresAt: 1_000, delivered: false, payload: true };
const snapshot: WorkflowWorkbenchSnapshot = {
  workspaceKey,
  definitions: [
    { ...job, triggers: [{ kind: "webhook", perMinute: 2 }] },
    { ...job, version: 2, triggers: [
      { kind: "interval", everyMs: 5_000 },
      { kind: "daily", minuteUTC: 540 },
      { kind: "webhook", perMinute: 2 },
      { kind: "issue", event: "opened" },
      { kind: "pr", event: "closed" },
    ] },
    { ...job, workspaceKey: otherWorkspace, id: "Foreign workflow", triggers: [] },
  ],
  runs: [
    { ...run, status: "sleeping", wakeAt: 10_000 },
    { ...run, id: "run-2", startKey: "second", status: "waiting_question", question: "Proceed?", questionId: "exact-question" },
    { ...run, workspaceKey: otherWorkspace, id: "another-run", status: "running" },
  ],
  hooks: [{ workspaceKey, workflow: job.id, version: 2, minute: 0, count: 0 }],
  signals: [
    signal,
    { ...signal, delivered: true, signalKey: "Delivered signal" },
    { ...signal, workspaceKey: otherWorkspace, signalKey: "Foreign signal" },
  ],
  kv: [
    { workspaceKey, namespace: "cache", name: "value", value: { visible: "remote A value" } },
    { workspaceKey: otherWorkspace, namespace: "cache", name: "value", value: "remote B value" },
    { workspaceKey: workspacePath, namespace: "cache", name: "value", value: "local fallback value" },
  ],
};
const pullRequest = { url: "https://example.test/repo/pull/2", title: "Review parser", status: "Open" };
const detail: WorkflowRunDetail = {
  workspaceKey,
  runId: run.id,
  steps: [
    { id: "start", title: "Prepare inputs", status: "completed" },
    { id: "sleep", title: "Wait for review window", status: "sleeping", wakeAt: 10_000 },
    { id: "active", title: "Check context", status: "running" },
    { id: "gate", title: "Wait for review", status: "waiting_question" },
  ],
  transcript: [{ id: "message-1", subagent: "Reviewer", text: "The parser has been reviewed." }],
  pullRequests: [pullRequest],
};

test("workbench splits the live run and linked details, submits exact wait commands and isolates KV by workspace", async (t) => {
  const originalFormData = globalThis.FormData;
  globalThis.FormData = window.FormData;
  t.after(() => { globalThis.FormData = originalFormData; });

  const container = window.document.getElementById("root")!;
  const root = createRoot(container);
  t.after(() => act(() => root.unmount()));
  const answer = t.mock.fn<ServerWorkflowWorkbenchProps["onAnswerQuestion"]>(async () => {});
  const send = t.mock.fn<ServerWorkflowWorkbenchProps["onSignal"]>(async () => {});
  const open = t.mock.fn<NonNullable<ServerWorkflowWorkbenchProps["onOpenPullRequest"]>>();
  const props: ServerWorkflowWorkbenchProps = {
    workspacePath,
    workspaceIdentity: ` ${workspaceKey} `,
    snapshot,
    runDetails: [{
      ...detail,
      workspaceKey: otherWorkspace,
      transcript: [{ id: "hidden", subagent: "Foreign agent", text: "Foreign transcript" }],
    }, detail],
    onAnswerQuestion: answer,
    onSignal: send,
    onOpenPullRequest: open,
  };
  const render = (overrides?: Partial<ServerWorkflowWorkbenchProps>) =>
    act(async () => root.render(<ServerWorkflowWorkbench {...props} {...overrides} />));
  const section = (label: string) => container.querySelector<HTMLElement>(`section[aria-label="${label}"]`)!;
  const click = (button: HTMLButtonElement) => act(async () => button.click());
  const set = (form: HTMLFormElement, name: string, value: string) => {
    const field = form.elements.namedItem(name) as HTMLInputElement | HTMLTextAreaElement;
    field.value = value;
  };
  const submit = (form: HTMLFormElement) => act(async () => form.requestSubmit());
  await render();

  const definitions = section("Workflow definitions").textContent!;
  for (const label of [
    "Version 1", "Version 2", "Webhook · Inactive", "Webhook · Active",
    "Interval · every 5000 ms", "Daily · 09:00 UTC", "Issue · opened", "Pull request · closed",
  ]) assert.ok(definitions.includes(label), label);
  const timeline = section("Live run timeline");
  assert.equal(timeline.querySelector("time")?.dateTime, "1970-01-01T00:00:10.000Z");
  const steps = timeline.querySelector('[aria-label="Run steps"]')!.textContent!;
  for (const label of ["Completed", "Sleeping", "Running", "Waiting for answer"]) {
    assert.ok(steps.includes(label), label);
  }
  assert.match(timeline.textContent!, /ready · signal-1/);
  assert.match(section("Subagent transcript").textContent!, /The parser has been reviewed/);
  const prButton = section("Linked pull requests").querySelector("button")!;
  assert.equal(prButton.textContent, pullRequest.title);
  await click(prButton);
  assert.deepEqual(open.mock.calls[0]?.arguments, [{ workspaceKey, runId: run.id, url: pullRequest.url }]);
  const kv = section("Workspace key-value store");
  assert.match(kv.textContent!, /remote A value/);
  assert.doesNotMatch(container.textContent!, /Foreign|another-run|remote B value|local fallback value|Delivered signal/);

  await click([...timeline.querySelectorAll("button")].find((button) => button.textContent?.includes("run-2"))!);
  assert.match(timeline.textContent!, /Proceed\?/);
  assert.match(section("Subagent transcript").textContent!, /No transcript available/);
  const question = timeline.querySelector<HTMLFormElement>('form[aria-label="Send answer"]')!;
  set(question, "answer", "false");
  await submit(question);
  assert.deepEqual(answer.mock.calls[0]?.arguments, [{
    workspaceKey, runId: "run-2", questionId: "exact-question", answer: false,
  }]);

  const signalForm = timeline.querySelector<HTMLFormElement>('form[aria-label="Send signal"]')!;
  set(signalForm, "channel", "ready");
  set(signalForm, "signalKey", "signal-2");
  set(signalForm, "payload", "invalid JSON");
  await submit(signalForm);
  assert.match(signalForm.querySelector('[role="alert"]')!.textContent!, /valid JSON/);
  assert.equal(send.mock.callCount(), 0);
  set(signalForm, "payload", '{"ready":true}');
  await submit(signalForm);
  assert.deepEqual(send.mock.calls[0]?.arguments, [{
    workspaceKey, channel: "ready", signalKey: "signal-2", payload: { ready: true },
  }]);
  assert.match(kv.textContent!, /remote A value/);

  await render({ workspaceIdentity: otherWorkspace });
  assert.match(container.textContent!, /Workflow data unavailable/);
  assert.doesNotMatch(container.textContent!, /remote A value|Proceed/);
  await render({ workspaceIdentity: " ", snapshot: { ...snapshot, workspaceKey: workspacePath } });
  assert.match(section("Workspace key-value store").textContent!, /local fallback value/);
  assert.doesNotMatch(container.textContent!, /remote A value|remote B value/);
});
