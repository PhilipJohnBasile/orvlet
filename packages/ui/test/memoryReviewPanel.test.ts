// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/memoryReviewPanel.test.ts
// Settings → Memory → Review memories (specs/memory-review-corrections.md): the panel shows each
// memory's summary, time label and source trace, edits a summary, deletes only after confirmation,
// hides a task's memories, adds and removes exclusions and restores a replaced memory, all through
// the memory service; the texts are English.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import type { OrvletMemoryReviewResult, OrvletMemoryRevision } from "@orvlet/shared";
import { settingsHarness } from "./settingsUiHarness.js";

function initialReview(): OrvletMemoryReviewResult {
  return {
    folderId: "project-0123456789abcdef",
    today: "2026-11-13",
    revision: 4,
    memories: [
      {
        name: "tokyo-trip",
        description: "Trip to Tokyo for the design offsite",
        body: "Offsite in Tokyo.",
        type: "project",
        layer: "pinned",
        author: "model",
        originTaskId: "task-a",
        updatedAt: Date.parse("2026-10-09T10:00:00Z"),
        status: "shown",
        event: { start: "2026-11-02", end: "2026-11-09", state: "past", label: "past: ended 2026-11-09 (4 days ago)" },
        supersedes: [],
        mergedFrom: [{ name: "travel-plan", taskId: "task-old" }],
        pinned: true,
        editedByUser: false,
        sensitive: [],
      },
      {
        name: "indent-tabs",
        description: "Indentation preference",
        body: "Tabs.",
        type: "feedback",
        layer: "semantic",
        author: "user",
        updatedAt: Date.parse("2026-10-10T10:00:00Z"),
        status: "shown",
        supersedes: ["indent-spaces"],
        mergedFrom: [],
        contradictedBy: "indent-guide",
        pinned: false,
        editedByUser: true,
        sensitive: [],
      },
      {
        name: "health-note",
        description: "Health context",
        body: "Hidden text.",
        layer: "identity",
        author: "model",
        updatedAt: Date.parse("2026-10-01T10:00:00Z"),
        status: "hidden",
        hiddenBy: { exclusionId: "aaaaaaaaaaaa", kind: "phrase", label: 'Never remember "back pain"' },
        supersedes: [],
        mergedFrom: [],
        pinned: false,
        editedByUser: false,
        sensitive: [],
      },
    ],
    replaced: [{ name: "indent-spaces", description: "Indentation preference", supersededBy: "indent-tabs", updatedAt: 1 }],
    exclusions: [
      { id: "aaaaaaaaaaaa", kind: "phrase", label: 'Never remember "back pain"', createdAt: 1 },
      { id: "bbbbbbbbbbbb", kind: "deleted", label: 'Deleted memory "old-plan"', createdAt: 2 },
    ],
    truncated: false,
    includeSensitive: false,
    sensitiveNotices: [],
  };
}

test("the review panel shows sources and time, and every action goes through the memory service", async () => {
  const calls: Array<{ workspaceId: string; revision: OrvletMemoryRevision }> = [];
  let reviews = 0;
  const service = {
    reviewProjectMemory: async ({ workspaceId }: { workspaceId: string }) => {
      assert.equal(workspaceId, "project-0123456789abcdef");
      reviews += 1;
      return initialReview();
    },
    reviseProjectMemory: async (params: { workspaceId: string; revision: OrvletMemoryRevision }) => {
      calls.push(params);
      return { message: `Applied ${params.revision.action}.`, revision: 5 + calls.length };
    },
  };
  const env = await settingsHarness(async () => {
    const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
    const { MemoryReviewPanel } = await import("../src/settings/MemoryReviewPanel.js");
    return function Wrapped() {
      return createElement(OrvletIntlProvider, null, createElement(MemoryReviewPanel, { service, workspaceId: "project-0123456789abcdef" }));
    };
  });
  const text = () => document.body.textContent ?? "";
  const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  const setValue = async (testId: string, value: string) => {
    const element = document.querySelector(`[data-testid="${testId}"]`) as HTMLInputElement | null;
    assert.ok(element, `missing ${testId}`);
    const prototype = element.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
      element.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
  };
  try {
    await settle();
    assert.match(text(), /Review memories/u);
    assert.match(text(), /Today is 2026-11-13\./u);
    assert.match(text(), /Trip to Tokyo for the design offsite/u);
    assert.match(text(), /past: ended 2026-11-09 \(4 days ago\)/u);
    assert.match(text(), /Saved by the agent in task task-a/u);
    assert.match(text(), /Merged from travel-plan \(task task-old\)/u);
    assert.match(text(), /Written by you/u);
    assert.match(text(), /Replaces indent-spaces/u);
    assert.match(text(), /Possibly contradicted by indent-guide/u);
    assert.match(text(), /Hidden: Never remember "back pain"/u);
    assert.match(text(), /Replaced by indent-tabs/u);
    assert.match(text(), /Allow again/u);

    await env.click("settings-memory-review-edit-tokyo-trip");
    await setValue("settings-memory-review-summary-input-tokyo-trip", "Tokyo offsite (done)");
    await env.click("settings-memory-review-save-tokyo-trip");
    assert.deepEqual(calls.at(-1)?.revision, { action: "edit", name: "tokyo-trip", description: "Tokyo offsite (done)" });
    assert.match(text(), /Applied edit\./u, "the CLI's answer is shown");

    // Delete asks first; nothing is sent until the user confirms.
    const before = calls.length;
    await env.click("settings-memory-review-delete-indent-tabs");
    assert.equal(calls.length, before);
    assert.match(text(), /Delete “indent-tabs” permanently\?/u);
    assert.match(text(), /This cannot be undone\./u);
    await env.click("settings-memory-review-delete-confirm");
    assert.deepEqual(calls.at(-1)?.revision, { action: "delete", names: ["indent-tabs"] });

    await env.click("settings-memory-review-hide-task-tokyo-trip");
    assert.deepEqual(calls.at(-1)?.revision, { action: "exclude", exclusion: { kind: "task", taskId: "task-a" } });

    await setValue("settings-memory-review-phrase-input", "Project Falcon");
    await env.click("settings-memory-review-phrase-add");
    assert.deepEqual(calls.at(-1)?.revision, { action: "exclude", exclusion: { kind: "phrase", phrase: "Project Falcon" } });

    await env.click("settings-memory-review-exclusion-remove-bbbbbbbbbbbb");
    assert.deepEqual(calls.at(-1)?.revision, { action: "removeExclusion", exclusionId: "bbbbbbbbbbbb" });
    await env.click("settings-memory-review-restore-indent-spaces");
    assert.deepEqual(calls.at(-1)?.revision, { action: "restore", name: "indent-spaces" });
    assert.ok(calls.every((call) => call.workspaceId === "project-0123456789abcdef"));
    assert.ok(reviews >= calls.length + 1, "the review is reloaded after every revision");
  } finally {
    await env.dispose();
  }
});

test("an older CLI without the review methods gets a clear message", async () => {
  const service = {
    reviewProjectMemory: async () => {
      throw new Error("Method not found: memory/review");
    },
    reviseProjectMemory: async () => ({ message: "", revision: 0 }),
  };
  const env = await settingsHarness(async () => {
    const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
    const { MemoryReviewPanel } = await import("../src/settings/MemoryReviewPanel.js");
    return function Wrapped() {
      return createElement(OrvletIntlProvider, null, createElement(MemoryReviewPanel, { service, workspaceId: "project-0123456789abcdef" }));
    };
  });
  try {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    assert.match(document.body.textContent ?? "", /Memory review needs the current Orvlet CLI/u);
  } finally {
    await env.dispose();
  }
});

test("the review texts are English and registered in the locale table", async () => {
  const { default: messages } = await import("../src/i18n/locales/en-US.js");
  const table = messages as Record<string, string>;
  assert.equal(table["settings.memory.review.title"], "Review memories");
  assert.equal(table["settings.memory.review.deleteConfirm"], "Delete permanently");
  assert.match(table["settings.memory.review.deleteDescription"] ?? "", /will not save it again from earlier conversations/u);
  for (const [key, value] of Object.entries(table).filter(([key]) => key.startsWith("settings.memory.review."))) {
    assert.match(value, /^[\x20-\x7E“”…→·—]+$/u, `${key} is plain English`);
  }
});
