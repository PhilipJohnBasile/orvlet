// specs/support-bundle-row-1022.md. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/supportBundleDialog.row1022.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { AppUsageSnapshot } from "@orvlet/shared";
import type {
  SupportBundleDraftSaveRequest,
  SupportBundlePreview,
  SupportBundlePreviewRequest,
  SupportBundleSaveRequest,
} from "@orvlet/shared/support-bundle";
import { FeedbackDialog } from "../src/feedback/FeedbackDialog.js";
import { parseSupportBundleExcludeTerms } from "../src/feedback/SupportBundleDialog.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

const usage = { range: "30d", generatedAt: 1, timeZone: "UTC", source: "agent-db" } as unknown as AppUsageSnapshot;

function previewFor(request: SupportBundlePreviewRequest, n: number): SupportBundlePreview {
  const names = request.sections.map((section) => `${section}/${section}.txt`).filter((name) => !request.excludedFiles.includes(name));
  return {
    previewId: `preview-000${n}`,
    issueDraft: `## What happened\n\n${request.description}\n`,
    manifest: {
      schemaVersion: 2,
      createdAt: "2026-10-11T12:00:00.000Z",
      submitted: false,
      about: "Version: test",
      sections: (["diagnostics", "logs", "analytics", "exports"] as const).map((id) => ({
        id,
        selected: request.sections.includes(id),
        included: names.filter((name) => name.startsWith(`${id}/`)).length,
        note: `${id} note`,
      })),
      files: [],
      skipped: [{ name: "logs/binary.log", section: "logs", reason: "not a text file" }],
      excludedByUser: request.excludedFiles.map((name) => ({ name, section: name.split("/")[0] as "logs" })),
      excludeTermCount: request.excludeTerms.length,
      issueDraft: { name: "issue-draft.md", editable: true },
    },
    files: names.map((name) => ({
      name,
      section: name.split("/")[0] as "logs",
      bytes: 10,
      redactions: 2,
      excerpt: `redacted ${name} ***REDACTED***`,
      excerptTruncated: false,
    })),
  };
}

test("exclusion words are trimmed, deduplicated and short entries are refused", () => {
  assert.deepEqual(parseSupportBundleExcludeTerms(" Acme \nacme\nab\n\nProject X\n"), { terms: ["Acme", "Project X"], tooShort: 1 });
});

test("Feedback opens the support bundle: select, preview, leave a file out, edit the draft, save, reopen; nothing is sent", async () => {
  const fetched: unknown[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (...args: unknown[]) => {
    fetched.push(args);
    throw new Error("no network in this test");
  }) as typeof fetch;
  const previews: SupportBundlePreviewRequest[] = [];
  const saves: SupportBundleSaveRequest[] = [];
  const draftSaves: SupportBundleDraftSaveRequest[] = [];
  const opened: string[] = [];
  const commands: string[] = [];
  let usageReads = 0;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const doc = testDom.window.document;
  const q = <T extends Element = HTMLElement>(selector: string) => doc.querySelector<T>(selector);
  const setText = async (element: HTMLTextAreaElement | HTMLInputElement, value: string) => {
    const proto = element instanceof testDom.window.HTMLTextAreaElement ? testDom.window.HTMLTextAreaElement.prototype : testDom.window.HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
      element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
  };
  const click = async (selector: string) => {
    const element = q<HTMLButtonElement>(selector);
    assert.ok(element, selector);
    await act(async () => element.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  };
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <FeedbackDialog
            open
            draft={{ title: "Panel stays blank", body: "It happens after a restart." }}
            onOpenChange={() => {}}
            loadUsageSnapshot={async () => {
              usageReads += 1;
              return usage;
            }}
            platform={{
              openExternal: (url: string) => opened.push(url),
              executeDesktopCommand: async (command: string) => {
                commands.push(command);
              },
              pickSupportBundleFiles: async () => ({ files: [{ id: "picked-0001", name: "task.otlp.json", bytes: 42 }], refused: [] }),
              previewSupportBundle: async (request) => {
                previews.push(request);
                return previewFor(request, previews.length);
              },
              saveSupportBundle: async (request) => {
                saves.push(request);
                return { status: "saved", directory: "/tmp/out/orvlet-support-bundle-1", fileCount: 3 };
              },
              openSupportBundle: async () => ({
                status: "opened",
                openId: "opened-0001",
                directory: "/tmp/out/orvlet-support-bundle-1",
                manifest: previewFor({ sections: ["logs"], excludedFiles: [], excludeTerms: [], exportFileIds: [], usage: null, description: "" }, 9).manifest,
                issueDraft: "## What happened\n\nSaved draft\n",
              }),
              saveSupportBundleDraft: async (request) => {
                draftSaves.push(request);
                return { status: "saved" };
              },
            }}
          />
        </OrvletIntlProvider>,
      ),
    );
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    await click("[data-testid=feedback-save-bundle]");
    assert.ok(q("[data-testid=support-bundle-dialog]"), "the bundle dialog opens instead of writing a report");
    assert.deepEqual(commands, []);
    assert.equal(q<HTMLButtonElement>("[data-testid=support-bundle-save]")!.disabled, true, "Save needs a preview first");

    await click("[data-testid=support-bundle-section-analytics]");
    await click("[data-testid=support-bundle-section-exports]");
    await click("[data-testid=support-bundle-add-files]");
    assert.match(q("[data-testid=support-bundle-added-files]")!.textContent ?? "", /task\.otlp\.json/u);
    await setText(q<HTMLTextAreaElement>("[data-testid=support-bundle-exclude-terms]")!, "Acme Corp\nab");
    assert.match(doc.body.textContent ?? "", /1 entries are too short/u);
    await click("[data-testid=support-bundle-preview]");
    assert.equal(previews.length, 1);
    assert.deepEqual(previews[0], {
      sections: ["diagnostics", "logs", "analytics", "exports"],
      excludedFiles: [],
      excludeTerms: ["Acme Corp"],
      exportFileIds: ["picked-0001"],
      usage,
      description: "Panel stays blank\n\nIt happens after a restart.",
    });
    assert.equal(usageReads, 1);
    const coverage = q("[data-testid=support-bundle-coverage]")!.textContent ?? "";
    assert.match(coverage, /Recent app and agent logs: 1 files/u);
    assert.match(doc.body.textContent ?? "", /Skipped logs\/binary\.log: not a text file/u);
    assert.match(q("[data-file='logs/logs.txt']")!.textContent ?? "", /redacted logs\/logs\.txt \*\*\*REDACTED\*\*\*/u);

    // Leaving a file out re-previews with that exclusion.
    await click("[data-testid='support-bundle-file-logs/logs.txt']");
    assert.equal(previews.length, 2);
    assert.deepEqual(previews[1]!.excludedFiles, ["logs/logs.txt"]);
    assert.ok(q("[data-excluded-file='logs/logs.txt']"));

    // A changed selection makes the preview stale until it is updated.
    await setText(q<HTMLTextAreaElement>("[data-testid=support-bundle-exclude-terms]")!, "Acme Corp\nBeta Project");
    assert.ok(q("[data-testid=support-bundle-stale]"));
    assert.equal(q<HTMLButtonElement>("[data-testid=support-bundle-save]")!.disabled, true);
    await click("[data-testid=support-bundle-preview]");
    assert.equal(previews.length, 3);
    assert.deepEqual(previews[2]!.excludeTerms, ["Acme Corp", "Beta Project"]);

    await setText(q<HTMLTextAreaElement>("[data-testid=support-bundle-draft]")!, "## What happened\n\nEdited by me\n");
    await click("[data-testid=support-bundle-save]");
    assert.deepEqual(saves, [{ previewId: "preview-0003", issueDraft: "## What happened\n\nEdited by me\n" }]);
    assert.match(q("[data-testid=support-bundle-status]")!.textContent ?? "", /Nothing was sent/u);

    await click("[data-testid=support-bundle-open-saved]");
    const openedDraft = q<HTMLTextAreaElement>("[data-testid=support-bundle-opened-draft]")!;
    assert.match(openedDraft.value, /Saved draft/u);
    await setText(openedDraft, "## What happened\n\nSaved draft, more detail\n");
    await click("[data-testid=support-bundle-save-opened-draft]");
    assert.deepEqual(draftSaves, [{ openId: "opened-0001", issueDraft: "## What happened\n\nSaved draft, more detail\n" }]);
    assert.deepEqual(opened, [], "no browser was opened");
    assert.deepEqual(fetched, [], "no request is made");
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
  }
});
