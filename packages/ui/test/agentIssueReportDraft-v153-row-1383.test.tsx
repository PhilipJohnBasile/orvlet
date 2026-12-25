// specs/agent-drafted-feedback-report-v153-row-1383.md.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/agentIssueReportDraft-v153-row-1383.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { FeedbackDialog } from "../src/feedback/FeedbackDialog.js";
import { ISSUE_NEW_URL } from "../src/feedback/issueFeedback.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

test("an agent draft is redacted in the review dialog and opens externally only on request", async () => {
  const originalFetch = globalThis.fetch;
  const requests: unknown[] = [];
  globalThis.fetch = (async (...args: unknown[]) => {
    requests.push(args);
    throw new Error("the draft flow must not fetch");
  }) as typeof fetch;
  const opened: string[] = [];
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);

  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <FeedbackDialog
            open
            draft={{
              title: "Repeated tool failure",
              body: "The request failed for alice@example.com with token sk-proj-abcdefghijklmnopqrstuvwxyz012345 at /Users/alice/Library/Logs/orvlet.log.",
            }}
            onOpenChange={() => {}}
            platform={{ openExternal: (url: string) => opened.push(url) }}
          />
        </OrvletIntlProvider>,
      ),
    );

    const doc = testDom.window.document;
    const title = doc.querySelector<HTMLInputElement>("input[aria-label=Title]")!;
    assert.equal(title.value, "Repeated tool failure");
    const preview = doc.querySelector("[data-testid=feedback-preview]")!.textContent ?? "";
    assert.match(preview, /\[EMAIL\]/u);
    assert.match(preview, /\[USER_PATH\]/u);
    assert.doesNotMatch(preview, /sk-proj|alice@example\.com|\/Users\/alice/u);
    assert.match(doc.body.textContent ?? "", /secret-like values, e-mail addresses or home folder paths were replaced/u);
    assert.deepEqual(requests, [], "showing a draft does not make a request");
    assert.deepEqual(opened, [], "showing a draft does not open a browser");

    await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid=feedback-open-issue]")!.click());
    assert.equal(opened.length, 1);
    assert.ok(opened[0]!.startsWith(`${ISSUE_NEW_URL}?title=Repeated%20tool%20failure&body=`));
    assert.doesNotMatch(opened[0]!, /sk-proj|alice%40example\.com|%2FUsers%2Falice/u);
    assert.deepEqual(requests, [], "opening the browser link does not submit the issue");
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
  }
});

test("a manual Feedback dialog still starts blank", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <FeedbackDialog open onOpenChange={() => {}} platform={{ openExternal: () => undefined }} />
        </OrvletIntlProvider>,
      ),
    );
    const doc = testDom.window.document;
    assert.equal(doc.querySelector<HTMLInputElement>("input[aria-label=Title]")!.value, "");
    assert.equal(doc.querySelector<HTMLTextAreaElement>("textarea[aria-label='What happened?']")!.value, "");
  } finally {
    await act(async () => root.unmount());
  }
});
