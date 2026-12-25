// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2034 (specs/plan-pr-summary.md): Create pull request opens with the finished plan's summary as the
// description (with its note) and posts exactly that text; without a summary the description starts empty.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { CreatePullRequestDialog } from "../src/GitPanePullRequest.js";

const SUMMARY = "## Summary\nAdds the thing.\n\n## Changes\n- a\n\n## Testing\n- Step one: 4 of 4 tests pass";
const wait = (ms = 30) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

async function mount(props: { initialDraft?: { title: string; body: string; base: string } | null; bodyNote?: string | null }) {
  const created: Array<Record<string, unknown>> = [];
  const gitService = { createPullRequest: async (request: Record<string, unknown>) => (created.push(request), { ok: true, value: { number: 7 } }) };
  const services = { gitService } as unknown as IServiceAccessor;
  const root = createRoot(testDom.window.document.getElementById("root")!);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <ServiceProvider services={services}>
          <CreatePullRequestDialog open onOpenChange={() => {}} workspacePath="/w" branchName="orvlet/add-thing" onCreated={() => {}} {...props} />
        </ServiceProvider>
      </OrvletIntlProvider>,
    ),
  );
  await wait();
  return { root, created };
}

const body = () => testDom.window.document.getElementById("git-pr-body") as HTMLTextAreaElement | null;

test("row 2034: the plan summary is the description, with its note, and creating posts it unchanged", async () => {
  const { root, created } = await mount({ initialDraft: { title: "Adds the thing", body: SUMMARY, base: "main" }, bodyNote: "Description from the plan summary the agent wrote when the plan was done. Edit it before creating." });
  try {
    assert.equal(body()?.value, SUMMARY);
    assert.equal((testDom.window.document.getElementById("git-pr-title") as HTMLInputElement).value, "Adds the thing");
    assert.match(testDom.window.document.querySelector('[data-testid="git-pr-body-note"]')?.textContent ?? "", /Description from the plan summary/u);
    const form = testDom.window.document.querySelector("form")!;
    await act(async () => void form.dispatchEvent(new testDom.window.Event("submit", { bubbles: true, cancelable: true })));
    await wait();
    assert.equal(created.length, 1);
    assert.equal(created[0]!.body, SUMMARY, "the pull request body is the summary");
    assert.equal(created[0]!.title, "Adds the thing");
    assert.equal(created[0]!.base, "main");
  } finally {
    await act(async () => root.unmount());
  }
});

test("row 2034: without a summary the description starts empty and there is no note", async () => {
  const { root } = await mount({ initialDraft: null });
  try {
    assert.equal(body()?.value, "");
    assert.equal(testDom.window.document.querySelector('[data-testid="git-pr-body-note"]'), null);
  } finally {
    await act(async () => root.unmount());
  }
});
