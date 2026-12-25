// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/localManagedPolicy.row3125.test.tsx
// Settings presentation only; backend refusal and real Settings controls have separate row3125 gates.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ManagedRequirements } from "@orvlet/shared/managed-requirements";
import { testDom } from "./domGlobals.js";

type View = { managedRequirements?: ManagedRequirements | null };
type Service = { getCommandSandboxSettings: (request: Record<string, never>) => Promise<View> };
let service: Service | null = null;
mock.module(new URL("../src/hooks/useWorkspaceServices.tsx", import.meta.url), {
  namedExports: { useOptionalBaseWorkspaceServices: () => service ? { systemService: service } : null },
});
const { useLocalManagedPolicy } = await import("../src/hooks/useLocalManagedPolicy.js");
function Probe() {
  const webhook = useLocalManagedPolicy("webhookIntake");
  const cookies = useLocalManagedPolicy("cookieImport");
  return <><button data-feature="webhook" disabled={!webhook.allowed}>{webhook.statusMessage}</button><button data-feature="cookies" disabled={!cookies.allowed}>{cookies.statusMessage}</button></>;
}
const pending = () => {
  let resolve!: (view: View) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<View>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

test("local policy projection fails closed while unknown, distinguishes denial, and discards stale Host reads", async () => {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  const button = (feature: string) => container.querySelector<HTMLButtonElement>(`[data-feature="${feature}"]`)!;
  const requests: Record<string, never>[] = [];
  let next = pending();
  service = { getCommandSandboxSettings: (request) => { requests.push(request); return next.promise; } };
  const focus = async () => act(async () => { testDom.window.dispatchEvent(new testDom.window.Event("focus")); });
  try {
    await act(async () => root.render(<Probe />));
    assert.equal(button("webhook").disabled, true);
    assert.match(container.textContent!, /Checking/u);
    assert.doesNotMatch(container.textContent!, /Not allowed/u);
    assert.ok(requests.every((request) => Object.keys(request).length === 0), "Read base Local Host policy without a remote workspace selector");
    await act(async () => next.resolve({ managedRequirements: { version: 1, allowWebhookIntake: false, allowCookieImport: true } }));
    assert.equal(button("webhook").disabled, true);
    assert.equal(button("webhook").textContent, "Not allowed by your administrator.");
    assert.equal(button("cookies").disabled, false);

    next = pending();
    await focus();
    assert.equal(button("cookies").disabled, true, "Refresh cannot retain a stale grant");
    await act(async () => next.reject(new Error("transport failure")));
    assert.match(container.textContent!, /Could not read/u);
    assert.doesNotMatch(container.textContent!, /Not allowed/u);

    next = pending();
    await focus();
    await act(async () => next.resolve({}));
    assert.equal(button("cookies").disabled, true, "An older Host without a projection is unknown");

    next = pending();
    await focus();
    const oldRead = next;
    next = pending();
    await focus();
    await act(async () => next.resolve({ managedRequirements: { version: 1, allowWebhookIntake: false, allowCookieImport: false } }));
    await act(async () => oldRead.resolve({ managedRequirements: null }));
    assert.equal(button("cookies").disabled, true, "Older replies cannot replace a newer denial");

    next = pending();
    await focus();
    const disposedRead = next;
    service = { getCommandSandboxSettings: async () => ({ managedRequirements: null }) };
    await act(async () => root.render(<Probe />));
    assert.equal(button("cookies").disabled, false, "Explicit absence allows");
    await act(async () => disposedRead.resolve({ managedRequirements: { version: 1, allowCookieImport: false } }));
    assert.equal(button("cookies").disabled, false, "Old Host replies cannot change the new Host projection");
    service = null;
    await act(async () => root.render(<Probe />));
    assert.equal(button("webhook").disabled, true);
    assert.doesNotMatch(container.textContent!, /Not allowed/u);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    service = null;
  }
});
