import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { BrowserVerificationReceipt, IPlatformService } from "@orvlet/shared";
import { BrowserVerificationCard } from "../src/browser-use/BrowserVerificationCard.js";
import { browserVerificationOwnerMatches, readBrowserVerificationEvidence } from "../src/browser-use/browserVerificationEvidence.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ArtifactOpenerProvider } from "../src/artifacts/ArtifactOpenerContext.js";
import { toolCallRowToLegacyNode } from "../src/v4/toolCallRowAdapter.js";
import { toolCallRowSchema, type ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import { buildNodeReplDisplayModel } from "../src/lib/nodeReplToolDisplay.js";
import { testDom } from "./domGlobals.js";

Object.assign(globalThis, { React });

const verification: BrowserVerificationReceipt = { verificationId: "00000000-0000-4000-8000-000000000001", label: "Submit enabled",
  checkedUrl: "http://127.0.0.1/checked?version=1", checkedAt: 1, outcome: "failed", message: "The submit button is disabled.",
  workspaceKey: "remote:project", remoteSessionId: "remote-1", sessionId: "task-1", turnId: "turn-1",
  browserId: "iab:agent", browserGeneration: 4, tabId: "tab-1", revealToken: "synthetic-signature" };

function row(check: BrowserVerificationReceipt): ToolCallRow {
  return toolCallRowSchema.parse({ kind: "toolCall", rowId: 1, turnId: "turn-1", createdAt: 1, createdAtSeq: 1,
    toolCallId: "tool-1", toolName: "mcp__node_repl__js", status: "success", inputText: "", input: { title: "Check submit", code: "" },
    output: { text: "Budgeted tool output", display: { kind: "node_repl_images", verifications: [check] } } });
}

test("V4 durable display projects immutable recorded checks after raw output is budgeted", () => {
  const node = toolCallRowToLegacyNode(row(verification));
  const model = buildNodeReplDisplayModel(node.toolCall);
  assert.deepEqual(model.verifications, [verification]);
  assert.equal(model.verifications[0]?.checkedUrl, verification.checkedUrl);
  assert.equal(readBrowserVerificationEvidence({ ...node.toolCall, raw: { rawOutput: { responseMeta: { "orvlet/browserVerifications": [verification] } } } }).length, 0);
  assert.equal(browserVerificationOwnerMatches(verification, { taskId: "task-1", workspacePath: "/same/path", workspaceIdentity: " remote:project ", remoteSessionId: "remote-1" }), true);
  assert.equal(browserVerificationOwnerMatches(verification, { taskId: "task-1", workspacePath: "/same/path", remoteSessionId: "remote-1" }), false);
});

test("mounted card displays actual failed check and reveals only after human click in exact owner", async () => {
  const calls: unknown[] = [];
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  const platform = { browserViewRevealVerification: async (request: unknown) => { calls.push(request); return { revealed: false, reason: "document-changed" }; } } as IPlatformService;
  const render = async (taskId: string, check = verification) => act(async () => root.render(
    <PlatformProvider platform={platform}><ArtifactOpenerProvider available taskId={taskId} workspacePath="/same/path"
      workspaceIdentity=" remote:project " remoteSessionId="remote-1" onOpen={() => assert.fail("Reveal must not open an artifact or navigate")}>
      <BrowserVerificationCard verification={check} /></ArtifactOpenerProvider></PlatformProvider>));
  try {
    await render("task-1");
    assert.match(container.textContent ?? "", /The submit button is disabled/);
    assert.match(container.textContent ?? "", /version=1/);
    assert.equal(calls.length, 0, "mounting/displaying evidence cannot reveal");
    let button = container.querySelector<HTMLButtonElement>("button")!;
    assert.equal(button.disabled, false);
    await act(async () => button.click());
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { verification, workspaceKey: "remote:project", remoteSessionId: "remote-1", sessionId: "task-1", turnId: "turn-1" });
    assert.match(container.textContent ?? "", /document-changed/);
    await render("task-2");
    button = container.querySelector<HTMLButtonElement>("button")!;
    assert.equal(button.disabled, true);
    await act(async () => button.click());
    assert.equal(calls.length, 1);
    await render("task-1", { ...verification, outcome: "cancelled", revealToken: undefined });
    assert.equal(container.querySelector<HTMLButtonElement>("button")!.disabled, true);
    assert.match(container.textContent ?? "", /cancelled/);
  } finally { await act(async () => root.unmount()); container.remove(); }
});

test("late Reveal result cannot replace feedback after owner switch", async () => {
  let resolve!: (value: { revealed: boolean; reason?: string }) => void;
  const container = testDom.window.document.createElement("div");testDom.window.document.body.append(container);const root = createRoot(container);
  const platform = { browserViewRevealVerification: () => new Promise<{revealed:boolean;reason?:string}>(r => { resolve = r; }) } as IPlatformService;
  const render = async (taskId: string) => act(async () => root.render(<PlatformProvider platform={platform}>
    <ArtifactOpenerProvider available taskId={taskId} workspacePath="/path" workspaceIdentity="remote:project" remoteSessionId="remote-1" onOpen={() => {}}>
      <BrowserVerificationCard verification={verification} /></ArtifactOpenerProvider></PlatformProvider>));
  try {
    await render("task-1");
    await act(async () => container.querySelector<HTMLButtonElement>("button")!.click());
    await render("task-2");
    await act(async () => resolve({revealed:true}));
    assert.doesNotMatch(container.textContent ?? "", /Checked tab revealed/);
    assert.equal(container.querySelector<HTMLButtonElement>("button")!.disabled,true);
  } finally { await act(async () => root.unmount());container.remove(); }
});


test("desktop production bridge forwards Reveal and leaves older preloads unavailable", async () => {
  const calls: unknown[] = [];
  const host = testDom.window as unknown as { orvlet: Record<string, unknown> };
  const previous = host.orvlet;
  const request = { verification, workspaceKey: verification.workspaceKey, remoteSessionId: verification.remoteSessionId,
    sessionId: verification.sessionId, turnId: verification.turnId };
  try {
    host.orvlet = { browserViewRevealVerification: async (payload: unknown) => { calls.push(payload); return { revealed: true }; } };
    const source = new URL("../../desktop/src/renderer/src/desktopBrowserPlatformBridge.ts", import.meta.url);
    const current = await import(`${source.href}?row1444=current`);
    assert.deepEqual(await current.desktopBrowserPlatformBridge.browserViewRevealVerification(request), { revealed: true });
    assert.deepEqual(calls, [request]);
    host.orvlet = {};
    const legacy = await import(`${source.href}?row1444=legacy`);
    assert.equal(legacy.desktopBrowserPlatformBridge.browserViewRevealVerification, undefined);
  } finally { host.orvlet = previous; }
});
