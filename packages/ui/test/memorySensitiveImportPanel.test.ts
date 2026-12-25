// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/memorySensitiveImportPanel.test.ts
// Settings → Memory: Include sensitive topics with its reviewable notices (row 1765) and the import
// flow with a copyable prompt, proposed entries and a text export (row 1878). Every change goes to
// the memory service.
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import type { OrvletMemoryReviewResult, OrvletMemoryRevision } from "@orvlet/shared";
import { settingsHarness } from "./settingsUiHarness.js";

function review(overrides: Partial<OrvletMemoryReviewResult> = {}): OrvletMemoryReviewResult {
  return {
    folderId: "project-0123456789abcdef",
    today: "2026-10-24",
    revision: 1,
    memories: [
      {
        name: "asthma",
        description: "Health context",
        body: "The user has asthma.",
        type: "user",
        layer: "identity",
        author: "model",
        updatedAt: Date.parse("2026-10-20T10:00:00Z"),
        status: "shown",
        supersedes: [],
        mergedFrom: [],
        pinned: false,
        editedByUser: false,
        sensitive: ["health"],
      },
      {
        name: "tabs",
        description: "Prefers tabs",
        body: "Indent with tabs.",
        type: "feedback",
        layer: "semantic",
        author: "user",
        updatedAt: Date.parse("2026-10-21T10:00:00Z"),
        status: "shown",
        supersedes: [],
        mergedFrom: [],
        pinned: false,
        editedByUser: false,
        sensitive: [],
      },
    ],
    replaced: [],
    exclusions: [],
    truncated: false,
    includeSensitive: true,
    sensitiveNotices: [{ id: "aaaaaaaaaaaa", name: "asthma", categories: ["health"], at: 1 }],
    ...overrides,
  };
}

async function mount(data: OrvletMemoryReviewResult) {
  const calls: OrvletMemoryRevision[] = [];
  const service = {
    reviewProjectMemory: async () => data,
    reviseProjectMemory: async (params: { workspaceId: string; revision: OrvletMemoryRevision }) => {
      calls.push(params.revision);
      return { message: `Applied ${params.revision.action}.`, revision: 2 };
    },
  };
  const env = await settingsHarness(async () => {
    const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
    const { MemoryReviewPanel } = await import("../src/settings/MemoryReviewPanel.js");
    return function Wrapped() {
      return createElement(OrvletIntlProvider, null, createElement(MemoryReviewPanel, { service, workspaceId: "project-0123456789abcdef", projectLabel: "demo" }));
    };
  });
  const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  const setValue = async (id: string, value: string) => {
    const element = document.querySelector(`[data-testid="${id}"]`) as HTMLTextAreaElement | null;
    assert.ok(element, `missing ${id}`);
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(element, value);
      element.dispatchEvent(new window.Event("input", { bubbles: true }));
    });
  };
  await settle();
  return { env, calls, settle, setValue, text: () => document.body.textContent ?? "" };
}

test("the sensitive switch, its reviewable notices and the confirmation before removing entries", async () => {
  const { env, calls, settle, text } = await mount(review());
  try {
    assert.match(text(), /Include sensitive topics/u);
    assert.match(text(), /never saved, whatever this setting says/u);
    assert.match(text(), /Sensitive memories saved/u);
    assert.match(text(), /Saved “asthma” about a sensitive topic \(health\)/u);

    await env.click("settings-memory-sensitive-keep-aaaaaaaaaaaa");
    assert.deepEqual(calls.at(-1), { action: "reviewSensitive", ids: ["aaaaaaaaaaaa"] });
    await env.click("settings-memory-sensitive-keep-all");
    assert.deepEqual(calls.at(-1), { action: "reviewSensitive", ids: "all" });
    await env.click("settings-memory-sensitive-delete-aaaaaaaaaaaa");
    assert.match(text(), /Delete “asthma” permanently\?/u, "Delete goes through the confirmation dialog");
    await env.click("settings-memory-review-delete-confirm");
    assert.deepEqual(calls.at(-1), { action: "delete", names: ["asthma"] });

    // Turning it off asks first and says what will be removed.
    const before = calls.length;
    await env.click("settings-memory-sensitive-switch");
    assert.equal(calls.length, before, "nothing is sent before the confirmation");
    assert.match(text(), /Turn off sensitive topics\?/u);
    assert.match(text(), /remove the sensitive memories saved in this project \(1 found\)/u);
    await env.click("settings-memory-sensitive-off-confirm");
    assert.deepEqual(calls.at(-1), { action: "setIncludeSensitive", enabled: false });
    await settle();
  } finally {
    await env.dispose();
  }
});

test("turning the switch on needs no confirmation", async () => {
  const { env, calls } = await mount(review({ includeSensitive: false, sensitiveNotices: [] }));
  try {
    await env.click("settings-memory-sensitive-switch");
    assert.deepEqual(calls.at(-1), { action: "setIncludeSensitive", enabled: true });
  } finally {
    await env.dispose();
  }
});

test("import: a copyable prompt, pasted export, proposed entries to accept, then a save request", async () => {
  const { env, calls, setValue, text } = await mount(review({ includeSensitive: false, sensitiveNotices: [] }));
  try {
    const prompt = document.querySelector('[data-testid="settings-memory-import-prompt"]') as HTMLTextAreaElement;
    assert.match(prompt.value, /one per line, each starting with "- "/u);
    assert.match(text(), /Copy prompt/u);
    await setValue(
      "settings-memory-import-paste",
      ["## About me", "- Works as a backend engineer", "- Has asthma", "- SSN is 123-45-6789", "", "## Preferences", "- Prefers short answers"].join("\n"),
    );
    await env.click("settings-memory-import-review");
    assert.match(text(), /4 entries found/u);
    assert.match(text(), /Sensitive topic; turn on Include sensitive topics to save it/u);
    assert.match(text(), /Contains an ID or account number; never saved/u);
    assert.match(text(), /Save 2 selected/u, "blocked entries are not selected");
    await env.click("settings-memory-import-save");
    assert.deepEqual(calls.at(-1), {
      action: "importMemories",
      entries: [
        { description: "Works as a backend engineer", content: "Works as a backend engineer", type: "user" },
        { description: "Prefers short answers", content: "Prefers short answers", type: "feedback" },
      ],
    });
  } finally {
    await env.dispose();
  }
});

test("export shows the visible memories as text to copy", async () => {
  const { env, text } = await mount(review());
  try {
    await env.click("settings-memory-export-show");
    const exported = document.querySelector('[data-testid="settings-memory-export-text"]') as HTMLTextAreaElement;
    assert.match(exported.value, /^# Memory export: demo\n/u);
    assert.match(exported.value, /## Prefers tabs\n- type: feedback; layer: semantic; updated: 2026-10-21\n\nIndent with tabs\./u);
    assert.match(exported.value, /## Health context/u);
    assert.match(text(), /Copy export/u);
  } finally {
    await env.dispose();
  }
});

test("the new Settings texts are plain English", async () => {
  const { default: messages } = await import("../src/i18n/locales/en-US.js");
  const table = messages as Record<string, string>;
  for (const [key, value] of Object.entries(table).filter(([key]) => /^settings\.memory\.(sensitive|import|export)\./u.test(key))) {
    assert.match(value, /^[\x20-\x7E“”…→·—]+$/u, `${key} is plain English`);
  }
});
