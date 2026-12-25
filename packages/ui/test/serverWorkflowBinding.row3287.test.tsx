// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServerWorkflowService } from "@orvlet/services";
import type { WorkflowProjection, WorkflowScope, WorkflowSubagent } from "@orvlet/shared/server-workflows";
import { ServerWorkflowWorkbench } from "../src/workflows/ServerWorkflowWorkbench.js";
import { useServerWorkflowWorkbench } from "../src/workflows/useServerWorkflowWorkbench.js";

const workspacePath = "/same";
const workspaceKey = "remote:ssh:one:22:dev:/same";
const view = (key = workspaceKey): WorkflowProjection => ({
  workspaceKey: key, kv: [], hooks: [], signals: [], definitions: [], runs: [],
});

test("desktop binding waits for the owner, submits exact scoped commands, drops stale reads and releases listeners", async (t) => {
  const original = globalThis.FormData;
  globalThis.FormData = testDom.window.FormData;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  t.after(() => { act(() => root.unmount()); globalThis.FormData = original; });
  const projection = view();
  const old = Promise.withResolvers<WorkflowProjection>();
  const send = t.mock.fn<IServerWorkflowService["execute"]>(async () => {});
  const listeners = new Set<() => void>();
  const service: IServerWorkflowService = {
    read: async (scope) => scope.kind === "remote" && scope.remoteSessionId === "old" ? old.promise : projection,
    execute: send,
    onDynamicChange: () => (next) => {
      listeners.add(next);
      return { dispose: () => listeners.delete(next) };
    },
    async inspectSubagent({ runId, taskId }) {
      return {
        workspaceKey, runId, taskId, transcript: [{ id: "1", subagent: taskId, text: "Verified result" }],
        pullRequests: [{ title: "owner/repo#1", url: "https://github.com/owner/repo/pull/1" }],
      };
    },
  };
  const open = t.mock.fn((_url: string) => {});
  let binding: ReturnType<typeof useServerWorkflowWorkbench>;
  function Page({ session }: { session?: string }) {
    binding = useServerWorkflowWorkbench(service, workspacePath, workspaceKey, session, open);
    return binding ? <ServerWorkflowWorkbench workspacePath={workspacePath} workspaceIdentity={workspaceKey} {...binding} /> : null;
  }
  const render = async (session?: string) => act(async () => root.render(<Page session={session} />));
  const notify = () => act(async () => { for (const listener of listeners) listener(); });
  const submit = async (label: string, values: Record<string, string>) => {
    const form = container.querySelector<HTMLFormElement>(`form[aria-label="${label}"]`);
    assert.ok(form, label);
    for (const [name, value] of Object.entries(values)) {
      const field = form.elements.namedItem(name) as HTMLInputElement;
      if (field.type === "checkbox") field.checked = value === "on";
      else field.value = value;
    }
    await act(async () => form.requestSubmit());
  };
  await render("old");
  assert.equal(container.childElementCount, 0);
  await render("new");
  assert.equal(listeners.size, 1);
  await act(async () => old.resolve({ ...view(), kv: [{ workspaceKey, name: "old", namespace: "old", value: "STALE" }] }));
  assert.doesNotMatch(container.textContent!, /STALE/u);
  const scope = { kind: "remote", workspacePath, workspaceIdentity: workspaceKey, remoteSessionId: "new" } as const;
  await submit("Register version", { workflow: "deploy", version: "3", triggers: "invalid" });
  assert.equal(send.mock.callCount(), 0);
  const definition = { id: "deploy", version: 3, triggers: [{ kind: "webhook" as const, perMinute: 1 }] };
  await submit("Register version", { workflow: "deploy", version: "3", triggers: JSON.stringify(definition.triggers) });
  assert.deepEqual(send.mock.calls.at(-1)?.arguments[0], { scope, command: { kind: "register", definition } });
  assert.ok(!container.querySelector('form[aria-label="Start run"]'));
  projection.definitions.push({ ...definition, workspaceKey });
  await notify();
  await submit("Activate webhook", { approve: "on" });
  assert.deepEqual(send.mock.calls.at(-1)?.arguments[0], {
    scope, command: { kind: "activateWebhook", workflow: "deploy", version: 3, ownerApproved: true },
  });
  await submit("Submit webhook", { deliveryId: "receipt-1" });
  assert.deepEqual(send.mock.calls.at(-1)?.arguments[0], {
    scope, command: { kind: "webhook", workflow: "deploy", version: 3, deliveryId: "receipt-1" },
  });
  await submit("Start run", { startKey: "once" });
  assert.deepEqual(send.mock.calls.at(-1)?.arguments[0], { scope, command: { kind: "start", workflow: "deploy", startKey: "once" } });
  projection.runs.push({
    id: "durable", workspaceKey, workflow: "deploy", version: 3, startKey: "once",
    status: "waiting_question", questionId: "current-question", question: "Release?",
  });
  await notify();
  await submit("Send answer", { answer: "true" });
  assert.deepEqual(send.mock.calls.at(-1)?.arguments[0], {
    scope, command: { kind: "answer", runId: "durable", questionId: "current-question", answer: true },
  });
  await submit("Send signal", { channel: "ready", signalKey: "dedup", payload: "42" });
  assert.deepEqual(send.mock.calls.at(-1)?.arguments[0], {
    scope, command: { kind: "signal", channel: "ready", signalKey: "dedup", payload: 42 },
  });
  await submit("Save value", { namespace: "state", name: "revision", value: "3" });
  assert.deepEqual(send.mock.calls.at(-1)?.arguments[0], {
    scope, command: { kind: "set", namespace: "state", name: "revision", value: 3 },
  });
  await submit("Inspect subagent", { taskId: "child" });
  assert.match(container.textContent!, /Verified result/u);
  const pr = [...container.querySelectorAll("button")].find((button) => button.textContent === "owner/repo#1");
  assert.ok(pr);
  await act(async () => pr.click());
  assert.equal(open.mock.calls.at(-1)?.arguments[0], "https://github.com/owner/repo/pull/1");
  const stale = binding!;
  await render();
  assert.equal(container.childElementCount, 0);
  assert.equal(listeners.size, 0);
  await assert.rejects(stale.onCommand!({ kind: "cancel", runId: "durable" }));
  await render("next");
  projection.kv.push({ workspaceKey: "other", namespace: "a", name: "b", value: "FOREIGN" });
  await notify();
  assert.equal(container.childElementCount, 0);
});

test("hook supports local workspaceIdentity scopes and refuses offline or misclassified remote identities", async (t) => {
  const original = globalThis.FormData;
  globalThis.FormData = testDom.window.FormData;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  t.after(() => { act(() => root.unmount()); globalThis.FormData = original; });
  const localIdentity = "local:worktree-a";
  const projection = view(localIdentity);
  const readScopes: WorkflowScope[] = [];
  const listeners = new Set<() => void>();
  const service: IServerWorkflowService = {
    read: async (scope) => { readScopes.push(scope); return projection; },
    execute: async () => {},
    onDynamicChange: () => (next) => { listeners.add(next); return { dispose: () => listeners.delete(next) }; },
    inspectSubagent: async () => { throw Error("unused"); },
  };
  const open = () => {};
  function Page({ identity, session, kind }: { identity?: string; session?: string; kind?: "local" | "remote" }) {
    const binding = useServerWorkflowWorkbench(service, workspacePath, identity, session, open, kind);
    return binding ? <ServerWorkflowWorkbench workspacePath={workspacePath} workspaceIdentity={identity} {...binding} /> : null;
  }
  await act(async () => root.render(<Page identity={localIdentity} />));
  assert.equal(listeners.size, 1);
  assert.deepEqual(readScopes.at(-1), { kind: "local", workspacePath, workspaceIdentity: localIdentity });
  assert.ok(container.querySelector('section[aria-label="Workflow workbench"]'));
  // Offline remote identity fails closed even if kind="local" is requested.
  await act(async () => root.render(<Page identity={workspaceKey} kind="local" />));
  assert.equal(listeners.size, 0);
  assert.equal(container.childElementCount, 0);
  // Explicit kind="remote" without remoteSessionId fails closed even for non-prefixed identity strings.
  await act(async () => root.render(<Page identity="ssh:one" kind="remote" />));
  assert.equal(listeners.size, 0);
  assert.equal(container.childElementCount, 0);
});

test("stale or mismatched inspectSubagent resolutions cannot clobber another selected run's detail pane", async (t) => {
  const original = globalThis.FormData;
  globalThis.FormData = testDom.window.FormData;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  t.after(() => { act(() => root.unmount()); globalThis.FormData = original; });

  const localKey = "/same";
  const snapshot: WorkflowProjection = {
    workspaceKey: localKey,
    definitions: [{ id: "deploy", version: 1, workspaceKey: localKey, triggers: [] }],
    runs: [
      { id: "run-a", workspaceKey: localKey, workflow: "deploy", version: 1, startKey: "a", status: "running" },
      { id: "run-b", workspaceKey: localKey, workflow: "deploy", version: 1, startKey: "b", status: "running" },
    ],
    hooks: [], signals: [], kv: [],
  };
  const pending = new Map<string, ReturnType<typeof Promise.withResolvers<WorkflowSubagent>>>();
  const inspect = t.mock.fn(async (runId: string, taskId: string) => {
    const key = `${runId}:${taskId}`;
    const deferred = pending.get(key);
    if (deferred) return { ...(await deferred.promise), steps: [] };
    if (taskId === "wrong-run") {
      return { workspaceKey: localKey, runId: "run-b", steps: [], transcript: [{ id: "bad", subagent: taskId, text: "WRONG RUN" }], pullRequests: [] };
    }
    return {
      workspaceKey: localKey, runId, steps: [],
      transcript: [{ id: "b1", subagent: taskId, text: "Run B verified transcript" }],
      pullRequests: [{ title: "owner/repo#2", url: "https://github.com/owner/repo/pull/2" }],
    };
  });
  const render = (nextSnapshot = snapshot) => act(async () => root.render(
    <ServerWorkflowWorkbench
      workspacePath={localKey}
      snapshot={nextSnapshot}
      onCommand={async () => {}}
      onInspectSubagent={inspect}
      onSignal={async () => {}}
      onAnswerQuestion={async () => {}}
    />,
  ));
  const selectRunButton = (id: string) => {
    const button = [...container.querySelectorAll("button")].find((node) => node.textContent?.includes(id));
    assert.ok(button, id);
    return act(async () => button.click());
  };
  const submitInspect = async (taskId: string) => {
    const form = container.querySelector<HTMLFormElement>('form[aria-label="Inspect subagent"]');
    assert.ok(form);
    (form.elements.namedItem("taskId") as HTMLInputElement).value = taskId;
    await act(async () => form.requestSubmit());
  };

  await render();
  const slowA = Promise.withResolvers<WorkflowSubagent>();
  pending.set("run-a:child-a", slowA);
  await submitInspect("child-a");
  await selectRunButton("run-b");
  await submitInspect("child-b");
  assert.match(container.textContent!, /Run B verified transcript/u);
  assert.match(container.textContent!, /owner\/repo#2/u);

  // Late resolution from run-a must NOT overwrite or blank run-b's detail panel.
  await act(async () => slowA.resolve({
    workspaceKey: localKey, runId: "run-a", taskId: "child-a",
    transcript: [{ id: "a1", subagent: "child-a", text: "Run A stale transcript" }],
    pullRequests: [],
  }));
  assert.match(container.textContent!, /Run B verified transcript/u);
  assert.match(container.textContent!, /owner\/repo#2/u);
  assert.doesNotMatch(container.textContent!, /Run A stale transcript/u);

  // Switching away and back to run-a invalidates an earlier in-flight request for run-a.
  await selectRunButton("run-a");
  const slowA2 = Promise.withResolvers<WorkflowSubagent>();
  pending.set("run-a:child-a2", slowA2);
  await submitInspect("child-a2");
  await selectRunButton("run-b");
  await selectRunButton("run-a");
  await act(async () => slowA2.resolve({
    workspaceKey: localKey, runId: "run-a", taskId: "child-a2",
    transcript: [{ id: "a2", subagent: "child-a2", text: "Pre-switch stale transcript" }],
    pullRequests: [],
  }));
  assert.doesNotMatch(container.textContent!, /Pre-switch stale transcript/u);

  // Mismatched runId detail is rejected instead of accepted.
  await submitInspect("wrong-run");
  assert.doesNotMatch(container.textContent!, /WRONG RUN/u);
  assert.match(container.textContent!, /No matching subagent is available in this workspace\./u);

  // Snapshot-driven removal of run-a invalidates an in-flight inspection for run-a.
  const slowA3 = Promise.withResolvers<WorkflowSubagent>();
  pending.set("run-a:child-a3", slowA3);
  await submitInspect("child-a3");
  await render({ ...snapshot, runs: [snapshot.runs[1]!] });
  await act(async () => slowA3.resolve({
    workspaceKey: localKey, runId: "run-a", taskId: "child-a3",
    transcript: [{ id: "a3", subagent: "child-a3", text: "Removed run transcript" }],
    pullRequests: [],
  }));
  assert.doesNotMatch(container.textContent!, /Removed run transcript/u);
});
