import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { ModelSignatureRequest, ModelSignatureView } from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { useConfirmDialogStore } from "../src/store/confirmDialogStore.js";
import { ModelSignatureAction } from "../src/settings/model-library/ModelSignatureAction.js";

const fingerprint = "a".repeat(64);
const flush = async () => { await act(async () => new Promise((resolve) => setTimeout(resolve, 5))); };
test("Library signature workflow requires opening and fingerprint confirmation before trust or revoke", async () => {
  const calls: ModelSignatureRequest[] = [];
  let changes = 0;
  const services = { providerSettingsService: { modelSignature: async (request: ModelSignatureRequest): Promise<ModelSignatureView> => {
    calls.push(request);
    const status = request.signatureDecision ?? "unknown";
    return { model: "fixture", status, publisher: "Self-declared publisher", fingerprint, coveredFiles: 2, allowed: status === "trusted", detail: "Compare the fingerprint independently.", publishers: status === "unknown" ? [] : [{ fingerprint, label: "Self-declared publisher", decision: status }] };
  } } } as unknown as IServiceAccessor;
  const container = testDom.window.document.getElementById("root")!, root = createRoot(container);
  const button = (label: string) => [...testDom.window.document.querySelectorAll<HTMLButtonElement>("button")].find((value) => value.textContent === label)!;
  try {
    await act(async () => root.render(<ServiceProvider services={services}><ModelSignatureAction model="fixture" onChanged={() => { changes++; }} /></ServiceProvider>));
    assert.equal(calls.length, 0);
    await act(async () => button("Signature").click()); await flush();
    assert.deepEqual(calls, [{ model: "fixture" }]);
    assert.match(testDom.window.document.body.textContent!, /Loading blocked/u);
    assert.match(testDom.window.document.body.textContent!, /Self-declared publisher/u);
    await act(async () => button("Trust fingerprint").click());
    assert.equal(calls.length, 1);
    assert.match(useConfirmDialogStore.getState().pendingRequest!.description!, new RegExp(fingerprint, "u"));
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(false));
    assert.equal(calls.length, 1);
    await act(async () => button("Trust fingerprint").click());
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(true)); await flush();
    assert.deepEqual(calls[1], { model: "fixture", signatureFingerprint: fingerprint, signatureDecision: "trusted" });
    assert.match(testDom.window.document.body.textContent!, /Loading allowed/u);
    await act(async () => button("Revoke fingerprint").click());
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(true)); await flush();
    assert.equal(calls[2]?.signatureDecision, "revoked"); assert.equal(changes, 2);
    assert.match(testDom.window.document.body.textContent!, /Loading blocked/u);
  } finally { await act(async () => root.unmount()); useConfirmDialogStore.getState().settleConfirmation(false); }
});
