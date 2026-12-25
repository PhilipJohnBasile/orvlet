import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { GitHubWebhookFields } from "../src/settings/GitHubWebhookFields.js";
import { automationTriggerDraftOf, type AutomationTriggerDraft } from "../src/settings/AutomationTriggerFields.js";
const container = () => testDom.window.document.getElementById("root")!;
function deferred() { let resolve!: () => void; let reject!: (error: Error) => void; const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function services(save: (key: string, value: string) => Promise<void>) { return { credentialService: { save } } as unknown as IServiceAccessor; }
function mounted() {
  const root = createRoot(container()); let changes = 0;
  function Harness({ accessor, id }: { accessor: IServiceAccessor; id: string }) {
    const [draft, setDraft] = useState<AutomationTriggerDraft>({ ...automationTriggerDraftOf(undefined), kind: "github-pull-request-webhook", githubRepository: "acme/widgets" });
    return <ServiceProvider services={accessor}><OrvletIntlProvider><GitHubWebhookFields draft={draft} onChange={(next) => { changes++; setDraft(next); }} activity={[]} automationId={id} webhookPort={47811} /></OrvletIntlProvider></ServiceProvider>;
  }
  const render = (accessor: IServiceAccessor, id = "automation-1") => root.render(<Harness accessor={accessor} id={id} />);
  return { root, render, changes: () => changes };
}
function button() { return Array.from(container().querySelectorAll<HTMLButtonElement>("button")).find((item) => /Create secret|Replace secret|Saving secret/.test(item.textContent ?? ""))!; }
function input(text: string) {
  const control = container().querySelector<HTMLInputElement>("#automation-github-webhook-repository")!;
  Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(control, text);
  control.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}

test("explicit secret action saves once through the public service and preserves newer repository input", async () => {
  const pending = deferred(); const saved: Array<{ key: string; value: string }> = []; const view = mounted();
  const accessor = services(async (key, value) => { saved.push({ key, value }); await pending.promise; });
  try {
    await act(async () => view.render(accessor));
    await act(async () => { button().click(); button().click(); }); assert.equal(saved.length, 1); assert.equal(button().disabled, true);
    await act(async () => input("acme/newer")); await act(async () => pending.resolve());
    assert.match(saved[0]!.key, /^automation-github-webhook:[0-9a-f-]+$/u);
    assert.match(saved[0]!.value, /^orvgh_[0-9a-f]{64}$/u);
    assert.equal(container().querySelector<HTMLInputElement>("#automation-github-webhook-repository")!.value, "acme/newer");
    assert.equal(container().querySelector('[data-testid="automation-github-webhook-secret"]')?.textContent === saved[0]!.value, true);
    assert.match(container().textContent ?? "", /Ask before changes/);
  } finally { await act(async () => view.root.unmount()); }
});

for (const finish of ["resolve", "reject"] as const) test(`old secret ${finish} cannot affect a replacement service, including an ABA return`, async () => {
  const old = deferred(), current = deferred(); const saved: string[] = []; const view = mounted();
  const accessor = services(async (_key, value) => { saved.push(value); await (saved.length === 1 ? old.promise : current.promise); });
  const replacement = services(async () => {});
  try {
    await act(async () => view.render(accessor)); await act(async () => button().click());
    await act(async () => view.render(replacement)); await act(async () => view.render(accessor)); await act(async () => button().click());
    await act(async () => finish === "resolve" ? old.resolve() : old.reject(new Error("retired private error")));
    assert.equal(view.changes(), 0); assert.equal(container().querySelector('[data-testid="automation-github-webhook-secret"]') === null, true);
    assert.equal(button().disabled, true); assert.doesNotMatch(container().textContent ?? "", /retired private error/u);
    await act(async () => current.resolve()); assert.equal(view.changes(), 1);
    assert.equal(container().querySelector('[data-testid="automation-github-webhook-secret"]')?.textContent === saved[1], true);
  } finally { await act(async () => view.root.unmount()); }
});

test("credential refusal shows a generic recoverable error without publishing a reference or secret", async () => {
  const view = mounted();
  try {
    await act(async () => view.render(services(async () => { throw new Error("private cipher detail"); })));
    await act(async () => button().click()); assert.equal(view.changes(), 0);
    assert.equal(container().querySelector('[data-testid="automation-github-webhook-secret"]') === null, true);
    assert.match(container().textContent ?? "", /Unlock the system credential store/u); assert.doesNotMatch(container().textContent ?? "", /private cipher detail/u);
  } finally { await act(async () => view.root.unmount()); }
});

test("a secret saved after the editor closes never updates a later draft", async () => {
  const pending = deferred(); const view = mounted();
  await act(async () => view.render(services(async () => pending.promise))); await act(async () => button().click());
  await act(async () => view.root.unmount()); await act(async () => pending.resolve()); assert.equal(view.changes(), 0);
});
