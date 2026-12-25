// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ArchivePreviewBundle } from "@orvlet/shared/extended-file-preview";
import { decodeExtendedPreviewInWorker } from "../src/lib/extendedPreviewWorker.js";
import { ExtendedArchiveView } from "../src/previewPaneExtendedDataViews.js";

function installWorkers(t: TestContext, fail?: "construction" | "transfer") {
  const workers: FixtureWorker[] = [];
  class FixtureWorker extends window.EventTarget {
    terminated = false;
    request?: { id: number; kind: string; entryPath?: string };
    constructor() {
      super();
      if (fail === "construction") throw new Error("worker disabled by policy");
      workers.push(this);
    }
    postMessage(request: NonNullable<FixtureWorker["request"]>) {
      if (fail === "transfer") throw new Error("transfer refused");
      this.request = request;
    }
    terminate() { this.terminated = true; }
    respond(result: unknown) {
      this.dispatchEvent(new window.MessageEvent("message", { data: { id: this.request?.id, result } }));
    }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, "Worker");
  Object.defineProperty(globalThis, "Worker", { configurable: true, value: FixtureWorker });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "Worker", original);
    else Reflect.deleteProperty(globalThis, "Worker");
  });
  return workers;
}

const entries = ["first.png", "second.txt"].map((path) => ({ path, directory: false, size: 32, modified: null }));

test("Back releases a pending entry worker, reopening another entry ignores a late reply and an image URL is revoked", async (t) => {
  const workers = installWorkers(t);
  const created = t.mock.method(URL, "createObjectURL", () => "blob:fixture");
  const revoked = t.mock.method(URL, "revokeObjectURL", () => {});
  const listing = decodeExtendedPreviewInWorker("archive", new Uint8Array([1]), "files.zip");
  workers[0]!.respond({ format: "zip", entries });
  const bundle = await listing as ArchivePreviewBundle;
  const container = document.createElement("div");
  const root = createRoot(container);
  t.after(() => act(() => root.unmount()));
  await act(async () => root.render(<ExtendedArchiveView bundle={bundle} />));
  const click = async (label: string) => {
    const button = [...container.querySelectorAll("button")].find((b) => (b.ariaLabel ?? b.getAttribute("aria-label") ?? b.textContent) === label);
    assert.ok(button, "Expected an archive control for " + label);
    await act(async () => button.click());
  };
  await click("first.png");
  assert.equal(workers[1]?.request?.entryPath, "first.png");
  await click("Back to archive");
  assert.equal(workers[1]?.terminated, true);
  await click("second.txt");
  await act(async () => workers[2]!.respond(new TextEncoder().encode("Current text")));
  await act(async () => workers[1]!.respond(Uint8Array.of(1)));
  assert.equal(created.mock.callCount(), 0);
  assert.equal(container.querySelector("pre")?.textContent, "Current text");
  await click("Back to archive");
  await click("first.png");
  await act(async () => workers[3]!.respond(Uint8Array.of(1)));
  assert.equal(container.querySelector("img")?.getAttribute("src"), "blob:fixture");
  await click("Back to archive");
  assert.deepEqual(revoked.mock.calls.map((call) => call.arguments), [["blob:fixture"]]);
});

test("closing the file cancels the entry read and does not start additional work", async (t) => {
  const workers = installWorkers(t);
  const controller = new AbortController();
  const listing = decodeExtendedPreviewInWorker("archive", new Uint8Array([1]), "files.zip", controller.signal);
  workers[0]!.respond({ format: "zip", entries });
  const bundle = await listing as ArchivePreviewBundle;
  const read = bundle.readEntry("first.png");
  controller.abort();
  assert.equal(workers[1]!.terminated, true);
  await assert.rejects(read, { name: "AbortError" });
  await assert.rejects(bundle.readEntry("second.txt"), { name: "AbortError" });
  assert.equal(workers.length, 2);
});

test("a failed worker terminates and rejects the pending preview", async (t) => {
  const workers = installWorkers(t);
  for (const event of ["error", "messageerror"]) {
    const pending = decodeExtendedPreviewInWorker("rtf", new Uint8Array([1]), "error.rtf");
    const worker = workers.at(-1)!;
    worker.dispatchEvent(new window.Event(event));
    assert.equal(worker.terminated, true);
    await assert.rejects(pending, /preview worker/i);
  }
});

for (const failure of ["construction", "transfer"] as const) {
  test(`a worker ${failure} failure does not run the parser on the UI thread`, async (t) => {
    const workers = installWorkers(t, failure);
    const bytes = new TextEncoder().encode("{\\rtf1 readable}");
    await assert.rejects(decodeExtendedPreviewInWorker("rtf", bytes, "test.rtf"), /preview worker/i);
    assert.equal(workers.length, failure === "transfer" ? 1 : 0);
    if (failure === "transfer") assert.equal(workers[0]!.terminated, true);
  });
}
