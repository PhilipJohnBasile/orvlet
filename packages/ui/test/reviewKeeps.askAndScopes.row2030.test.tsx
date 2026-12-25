// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2030 follow-up (specs/review-and-diff.md, "Keep triage"): the per-hunk "Ask agent" action and Keep in
// read-only scopes, whose hunks come from the loaded patch and offer no Stage / Unstage / Revert.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { parseGitFilePatch, type GitDiffHunk } from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { GitPaneHunks } from "../src/GitPaneHunks.js";
import { buildHunkAskMessage } from "../src/GitPane/hunkAsk.js";
import { computeHunkKeepKeys } from "../src/GitPane/reviewKeeps.js";

const PATCH = [
  "diff --git a/a.ts b/a.ts",
  "--- a/a.ts",
  "+++ b/a.ts",
  "@@ -1,3 +1,3 @@ function f()",
  " keep",
  "-old one",
  "+new one",
  " keep",
  "@@ -20,2 +20,2 @@",
  "-old two",
  "+new two",
  "",
].join("\n");

const wait = (ms = 20) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
const context = { workspacePath: "/w", path: "/w/a.ts", displayName: "a.ts", source: "unstaged" as const, onChanged: () => {} };
const services = { gitService: {} } as unknown as IServiceAccessor;

async function mount(props: { ask?: { send?: (hunk: GitDiffHunk, question: string) => Promise<boolean> }; kept?: Set<string> }) {
  const toggles: string[] = [];
  const root = createRoot(testDom.window.document.getElementById("root")!);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <ServiceProvider services={services}>
          <GitPaneHunks
            context={context}
            revision={1}
            codeFontSizePx={12}
            readOnlyPatch={PATCH}
            ask={props.ask}
            keep={{ keptKeys: props.kept ?? new Set(), onToggle: (key) => void toggles.push(key), focusHunkKey: null, onFocused: () => {} }}
          />
        </ServiceProvider>
      </OrvletIntlProvider>,
    ),
  );
  await wait(40);
  return { root, toggles, container: testDom.window.document.getElementById("root")! };
}

test("row 2030: the ask message quotes the file, the hunk header and its removed and added lines plus the question", () => {
  const hunk = parseGitFilePatch(PATCH)!.hunks[0]!;
  const text = buildHunkAskMessage({ path: "src/a.ts", hunk, question: "  Why was this renamed? " });
  assert.equal(
    text,
    ["Question about a change in src/a.ts:", "", "```diff", "@@ -1,3 +1,3 @@ function f()", "-old one", "+new one", "```", "", "Why was this renamed?"].join("\n"),
  );
});

test("row 2030: read-only scope hunks offer Keep and Ask agent but no Stage, Unstage, Revert or line selection", async () => {
  const { root, container, toggles } = await mount({ ask: {} });
  try {
    const hunks = [...container.querySelectorAll('[data-testid="git-hunk"]')];
    assert.equal(hunks.length, 2);
    for (const hunk of hunks) {
      const ids = [...hunk.querySelectorAll("button")].map((button) => button.getAttribute("data-testid"));
      assert.deepEqual(ids.sort(), ["git-hunk-ask", "git-hunk-keep"]);
    }
    await act(async () => hunks[1]!.querySelector<HTMLElement>('[data-testid="git-hunk-keep"]')!.click());
    const expected = (await computeHunkKeepKeys("/w/a.ts", parseGitFilePatch(PATCH)!.hunks))[1];
    assert.deepEqual(toggles, [expected], "same content-hash key as the editable scopes");
  } finally {
    await act(async () => root.unmount());
  }
});

test("row 2030: Ask agent is disabled with a tooltip without a task; with one it sends the hunk and the question", async () => {
  const noTask = await mount({ ask: {} });
  try {
    const button = noTask.container.querySelector<HTMLButtonElement>('[data-testid="git-hunk-ask"]')!;
    assert.equal(button.disabled, true);
    assert.match(button.getAttribute("title") ?? "", /Open a task/);
  } finally {
    await act(async () => noTask.root.unmount());
  }
  const sent: { hunk: GitDiffHunk; question: string }[] = [];
  const withTask = await mount({ ask: { send: async (hunk, question) => (sent.push({ hunk, question }), true) } });
  try {
    const button = withTask.container.querySelectorAll<HTMLButtonElement>('[data-testid="git-hunk-ask"]')[1]!;
    assert.equal(button.disabled, false);
    await act(async () => button.click());
    const input = withTask.container.querySelector<HTMLInputElement>('[data-testid="git-hunk-ask-input"]')!;
    assert.ok(input, "a short prompt field opens");
    const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, "Is this safe?");
      input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await act(async () => withTask.container.querySelector<HTMLElement>('[data-testid="git-hunk-ask-send"]')!.click());
    await wait();
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.question, "Is this safe?");
    assert.equal(sent[0]!.hunk.oldStart, 20, "the second hunk");
    assert.equal(withTask.container.querySelector('[data-testid="git-hunk-ask-form"]'), null, "closed after an accepted send");
  } finally {
    await act(async () => withTask.root.unmount());
  }
});
