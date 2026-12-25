import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ExternalAgentTaskOptions } from "../src/v4/ExternalAgentTaskOptions.js";
import type { CommandAck } from "@orvlet/shared/orvlet-protocol-v4";
void testDom;
const model = JSON.stringify(["p", "m"]);
function answer(task: string, currentValue = ""): CommandAck {
  return { commandId: task, status: "accepted", revisionAtDecision: 0, result: { type: "externalAgentOptions", agentId: "opencode", options: { commands: [], options: [{ id: "model", name: "Model", category: "model", currentValue, values: [{ id: model, name: "Reported model" }] }, { id: "agent", name: "Agent", category: "other", currentValue: "build", values: [{ id: "build", name: "Build" }, { id: "plan", name: "Plan" }] }] } } };
}
test("fresh task UI discovers only on click and chooses via the public task command", async () => {
  const node = document.createElement("div"); document.body.append(node); const root = createRoot(node);
  const calls: any[] = [];
  const dispatch = async (type: string, payload: Record<string, unknown>, task: string | null) => { calls.push({ type, payload, task }); return answer(task!, type === "setExternalAgentOption" ? String(payload.value) : ""); };
  try {
    await act(async () => root.render(<ExternalAgentTaskOptions workspaceKey="remote:A" sessionId="fresh" agentId="opencode" dispatch={dispatch} />));
    assert.equal(calls.length, 0, "mount must not probe the server");
    await act(async () => (node.querySelector("button") as HTMLButtonElement).click());
    assert.deepEqual(calls[0], { type: "discoverExternalAgentOptions", payload: { agentId: "opencode" }, task: "fresh" });
    const select = node.querySelector<HTMLButtonElement>('button[aria-label="OpenCode Model"]')!;
    testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
    await act(async () => select.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    const options = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')];
    assert.equal(options[1]!.textContent, "Reported model");
    await act(async () => options[1]!.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    assert.deepEqual(calls[1], { type: "setExternalAgentOption", payload: { agentId: "opencode", optionId: "model", value: model }, task: "fresh" });
    assert.match(node.querySelector<HTMLButtonElement>('button[aria-label="OpenCode Model"]')!.textContent ?? "", /Reported model/u);
  } finally { await act(async () => root.unmount()); node.remove(); }
});
test("draft UI creates an empty task explicitly and stale discovery cannot populate a different target", async () => {
  const node = document.createElement("div"); document.body.append(node); const root = createRoot(node);
  let created = 0; let resolve!: (ack: CommandAck) => void; let calls = 0;
  const dispatch = async () => { calls++; return new Promise<CommandAck>(r => { resolve = r; }); };
  try {
    await act(async () => root.render(<ExternalAgentTaskOptions workspaceKey="A" sessionId={null} agentId="opencode" dispatch={dispatch} createDraft={async () => { created++; }} />));
    assert.equal(created, 0); await act(async () => (node.querySelector("button") as HTMLButtonElement).click());
    assert.equal(created, 1); assert.equal(calls, 0, "creating an empty task must not send a prompt or probe");
    await act(async () => root.render(<ExternalAgentTaskOptions workspaceKey="A" sessionId="first" agentId="opencode" dispatch={dispatch} />));
    await act(async () => (node.querySelector("button") as HTMLButtonElement).click());
    await act(async () => root.render(<ExternalAgentTaskOptions workspaceKey="B" sessionId="second" agentId="opencode" dispatch={dispatch} />));
    await act(async () => resolve(answer("first", model)));
    assert.equal(node.querySelector('button[aria-label="OpenCode Model"]'), null);
    assert.equal((node.querySelector("button") as HTMLButtonElement).disabled, false);
    await act(async () => root.render(<ExternalAgentTaskOptions workspaceKey="A" sessionId="first" agentId="opencode" dispatch={dispatch} />));
    assert.equal((node.querySelector("button") as HTMLButtonElement).disabled, false, "returning to A cannot resurrect stale pending state");
    await act(async () => (node.querySelector("button") as HTMLButtonElement).click());
    assert.equal(calls, 2);
    await act(async () => resolve(answer("first", model)));
    assert.ok(node.querySelector('button[aria-label="OpenCode Model"]'), "fresh discovery can populate A");
  } finally { await act(async () => root.unmount()); node.remove(); }
});

test("failed draft creation permits retry after target changes without clearing a newer creation", async () => {
  const node = document.createElement("div"); document.body.append(node); const root = createRoot(node);
  const requests: { resolve: () => void; reject: (error: Error) => void }[] = [];
  const createDraft = () => new Promise<void>((resolve, reject) => requests.push({ resolve, reject }));
  const dispatch = async () => answer("existing");
  const render = (workspaceKey: string, sessionId: string | null = null) => act(async () => root.render(<ExternalAgentTaskOptions workspaceKey={workspaceKey} sessionId={sessionId} agentId="opencode" dispatch={dispatch} createDraft={createDraft} />));
  const button = () => node.querySelector("button") as HTMLButtonElement;
  try {
    await render("A");
    await act(async () => button().click());
    await render("B", "existing");
    await act(async () => requests[0]!.reject(new Error("old failure")));
    await render("A");
    assert.equal(button().disabled, false, "returning to a failed draft permits retry");
    await act(async () => button().click());
    await render("B");
    await act(async () => button().click());
    await act(async () => requests[1]!.resolve());
    assert.equal(button().disabled, true, "old success cannot clear the new target's pending creation");
    await act(async () => requests[2]!.reject(new Error("current failure")));
    assert.equal(button().disabled, false);
    assert.match(node.textContent!, /current failure/);
    assert.doesNotMatch(node.textContent!, /old failure/);
  } finally { await act(async () => root.unmount()); node.remove(); }
});

test("late draft acceptance retains the task without stale promotion after navigation or unmount", async () => {
  for (const leave of ["navigate", "unmount"] as const) {
    const node = document.createElement("div"); document.body.append(node); const root = createRoot(node);
    let resolve!: () => void; let created = 0; let promoted = 0; let mounted = true;
    const createDraft = async (isCurrent = () => true) => {
      await new Promise<void>(done => { resolve = done; });
      created++;
      if (!isCurrent()) return;
      promoted++;
    };
    try {
      await act(async () => root.render(<ExternalAgentTaskOptions workspaceKey="A" sessionId={null} agentId="opencode" dispatch={async () => answer("unused")} createDraft={createDraft} />));
      await act(async () => (node.querySelector("button") as HTMLButtonElement).click());
      if (leave === "navigate") await act(async () => root.render(<ExternalAgentTaskOptions workspaceKey="B" sessionId="B" agentId="opencode" dispatch={async () => answer("B")} />));
      else { await act(async () => root.unmount()); mounted = false; }
      await act(async () => resolve());
      assert.equal(created, 1, "accepted task remains created");
      assert.equal(promoted, 0, "stale completion cannot promote a draft or navigate");
    } finally { if (mounted) await act(async () => root.unmount()); node.remove(); }
  }
});
