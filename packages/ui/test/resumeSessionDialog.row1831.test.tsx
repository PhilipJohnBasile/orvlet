// The /resume dialog view under jsdom (specs/composer-resume-session.md): source filter, CLI label,
// search, selection, preview and the resume callback. Run with:
// cd packages/ui && pnpm exec tsx --test test/resumeSessionDialog.row1831.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { ResumeSessionDialogView } from "../src/session-resume/ResumeSessionDialog.js";
import {
  buildResumeCandidates,
  type ResumeListItem,
  type ResumeOriginFilter,
  type ResumePreview,
} from "../src/session-resume/resumeSessionModel.js";

const items: ResumeListItem[] = [
  { taskId: "sess_cli", title: "Fix login redirect", workspacePath: "/work/app", gitBranch: "fix/login", updatedAt: 300, origin: "cli" },
  { taskId: "sess_app", title: "Refactor the router", workspacePath: "/work/app", updatedAt: 200, origin: "app" },
  { taskId: "sess_old", title: "Old chat", workspacePath: "/work/app", updatedAt: 100 },
];

function Harness({ onResume }: { onResume: (taskId: string) => void }) {
  const [query, setQuery] = useState("");
  const [origin, setOrigin] = useState<ResumeOriginFilter>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const candidates = buildResumeCandidates(
    items.filter((item) => !query.trim() || `${item.title} ${item.gitBranch ?? ""}`.toLowerCase().includes(query.trim().toLowerCase())),
    { currentTaskId: null, origin },
  );
  const preview: ResumePreview =
    selectedId === "sess_cli"
      ? { lastUser: "Fix the redirect", lastAssistant: "The router test passes." }
      : {};
  return (
    <ResumeSessionDialogView
      open
      onOpenChange={() => {}}
      query={query}
      onQueryChange={setQuery}
      origin={origin}
      onOriginChange={setOrigin}
      candidates={candidates}
      loading={false}
      selectedId={selectedId}
      onSelect={setSelectedId}
      preview={selectedId ? { status: "ready", preview } : { status: "idle" }}
      onResume={onResume}
    />
  );
}

test("the resume dialog filters by CLI origin, labels CLI sessions and previews the last turn", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const resumed: string[] = [];
  try {
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <Harness onResume={(taskId) => resumed.push(taskId)} />
        </OrvletIntlProvider>,
      ),
    );
    const doc = testDom.window.document;
    const rows = () => [...doc.querySelectorAll<HTMLElement>("[data-resume-session-row]")].map((row) => ({
      id: row.dataset.resumeSessionRow,
      origin: row.dataset.resumeSessionOrigin,
      text: row.textContent ?? "",
    }));
    assert.deepEqual(rows().map((row) => row.id), ["sess_cli", "sess_app", "sess_old"]);
    assert.match(rows()[0]!.text, /app · fix\/login · CLI/u);
    assert.equal(rows()[1]!.origin, "app");
    assert.equal(rows()[2]!.origin, "unknown");

    const filter = (name: string) => doc.querySelector<HTMLButtonElement>(`[data-resume-session-filter=${name}]`)!;
    assert.equal(filter("all").getAttribute("aria-pressed"), "true");
    await act(async () => filter("cli").click());
    assert.equal(filter("cli").getAttribute("aria-pressed"), "true");
    assert.deepEqual(rows().map((row) => row.id), ["sess_cli"], "only the CLI session stays");
    assert.equal(doc.querySelector("[data-resume-session-action]")?.hasAttribute("disabled"), true);

    await act(async () => doc.querySelector<HTMLElement>("[data-resume-session-row=sess_cli]")!.click());
    const preview = doc.querySelector("[data-resume-session-preview]")!.textContent ?? "";
    assert.match(preview, /You: Fix the redirect/u);
    assert.match(preview, /Assistant: The router test passes\./u);
    await act(async () => doc.querySelector<HTMLButtonElement>("[data-resume-session-action]")!.click());
    assert.deepEqual(resumed, ["sess_cli"]);

    await act(async () => filter("all").click());
    const search = doc.querySelector<HTMLInputElement>("input")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(search, "zzz");
      search.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    assert.equal(rows().length, 0);
    assert.match(doc.body.textContent ?? "", /No earlier session matches/u);
  } finally {
    await act(async () => root.unmount());
  }
});
