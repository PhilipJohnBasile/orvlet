// specs/issue-feedback.md. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/issueFeedback.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { FeedbackDialog } from "../src/feedback/FeedbackDialog.js";
import { ISSUE_NEW_URL, ISSUE_URL_MAX_CHARS, buildIssuePreview } from "../src/feedback/issueFeedback.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

const SYSTEM = { version: "3.14.0", build: "abcdef1234567890", electron: "41.0.3", chromium: "146.0" };

test("the issue URL is encoded, redacted and carries system details only when asked", () => {
  const preview = buildIssuePreview({
    title: "Crash & burn",
    body: "Key sk-proj-abcdefghijklmnopqrstuvwxyz012345 failed",
    includeSystemDetails: true,
    system: SYSTEM,
  });
  assert.ok(preview.url.startsWith(`${ISSUE_NEW_URL}?title=Crash%20%26%20burn&body=`));
  assert.doesNotMatch(preview.body, /sk-proj/);
  assert.equal(preview.redactions, 1);
  assert.match(preview.body, /Orvlet: 3\.14\.0 \(abcdef123456\)/);
  assert.match(preview.body, /macOS, Apple silicon/);
  const without = buildIssuePreview({ title: "t", body: "b", includeSystemDetails: false, system: SYSTEM });
  assert.doesNotMatch(without.body, /Orvlet:/);
  const long = buildIssuePreview({ title: "t", body: "x ".repeat(10_000), includeSystemDetails: true, system: SYSTEM });
  assert.equal(long.cut, true);
  assert.ok(long.url.length <= ISSUE_URL_MAX_CHARS);
  assert.match(long.body, /cut to fit the link/);
});

test("the dialog only opens the issue in the browser; no request is made", async () => {
  const fetched: unknown[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (...args: unknown[]) => {
    fetched.push(args);
    throw new Error("no network in this test");
  }) as typeof fetch;
  const opened: string[] = [];
  const commands: string[] = [];
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <FeedbackDialog
            open
            onOpenChange={() => {}}
            platform={{
              openExternal: (url: string) => opened.push(url),
              getWhatsNew: async () => ({ version: "3.14.0", commit: "abcdef1234567890", releaseNotes: "" }) as never,
              executeDesktopCommand: async (command: string) => {
                commands.push(command);
              },
            }}
          />
        </OrvletIntlProvider>,
      ),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    const doc = testDom.window.document;
    const submit = doc.querySelector<HTMLButtonElement>("[data-testid=feedback-open-issue]")!;
    assert.equal(submit.disabled, true, "a title is required");
    const titleInput = doc.querySelector<HTMLInputElement>("input[aria-label=Title]")!;
    const setValue = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(titleInput, "Panel does not open");
      titleInput.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    assert.match(doc.querySelector("[data-testid=feedback-preview]")!.textContent ?? "", /Orvlet: 3\.14\.0/);
    await act(async () => submit.click());
    assert.equal(opened.length, 1);
    assert.ok(opened[0]!.startsWith(`${ISSUE_NEW_URL}?title=Panel%20does%20not%20open`));
    await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid=feedback-save-bundle]")!.click());
    assert.deepEqual(commands, ["generateDiagnosticReport"]);
    assert.deepEqual(fetched, [], "no request is made");
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
  }
});

// Review findings F5 and F6 (scratch-ledger/verify-p5/probe-feedback3.ts).
test("a cut never splits a surrogate pair and never throws", () => {
  for (let offset = 0; offset < 100; offset += 1) {
    const preview = buildIssuePreview({
      title: "t",
      body: "y".repeat(offset) + "step \u{1F680} done\n".repeat(700),
      includeSystemDetails: true,
      system: SYSTEM,
    });
    assert.equal(preview.cut, true);
    assert.ok(preview.url.length <= ISSUE_URL_MAX_CHARS);
    assert.doesNotThrow(() => decodeURIComponent(preview.url.split("body=")[1]!));
  }
  assert.doesNotThrow(() => buildIssuePreview({ title: "lone \uD83D", body: "x", includeSystemDetails: false, system: SYSTEM }));
});

test("e-mail addresses and home folder paths are replaced and counted", () => {
  const preview = buildIssuePreview({
    title: "Crash for alice@example.com",
    body: "Log at /Users/alice/Library/Logs/orvlet.log",
    includeSystemDetails: false,
    system: SYSTEM,
  });
  assert.doesNotMatch(`${preview.title}\n${preview.body}`, /alice/);
  assert.equal(preview.redactions, 2);
});
