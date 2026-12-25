// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/composerV508TaskClose.test.ts
// specs/composer-v508-draft-history-quote-paste.md: a task's cleared-draft slot goes when the task
// closes (row 1649), and Quote in reply keeps the selection's Markdown (row 1680).
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import {
  clearedDraftSlotKey,
  hasClearedDraft,
  saveClearedDraft,
  watchTaskCloseForClearedDrafts,
} from "../src/v4/composer/clearedDraftSlot.ts";
import { useOpenTaskTabsStore } from "../src/lib/openTaskTabs.ts";
import { renderedSelectionToMarkdown } from "../src/lib/htmlPasteToMarkdown.ts";

test("a task's cleared draft is discarded when its tab leaves the strip; others stay", () => {
  const stop = watchTaskCloseForClearedDrafts(useOpenTaskTabsStore);
  try {
    const store = useOpenTaskTabsStore.getState();
    const local = { workspacePath: "/w" };
    const remote = { workspacePath: "/w", workspaceIdentity: "ssh://host/w" };
    store.open({ taskId: "a", ...local });
    store.open({ taskId: "b", ...local });
    store.open({ taskId: "a", ...remote });
    const draft = { text: "unsent", attachments: [] };
    const aKey = clearedDraftSlotKey("/w", "a");
    const bKey = clearedDraftSlotKey("/w", "b");
    const remoteKey = clearedDraftSlotKey("ssh://host/w", "a");
    const draftKey = clearedDraftSlotKey("/w", null);
    for (const key of [aKey, bKey, remoteKey, draftKey]) saveClearedDraft(key, draft);

    // Closing an unselected tab closes that task only; the same id in a remote project is another task.
    const tabs = useOpenTaskTabsStore.getState().tabs;
    const localA = tabs.find((tab) => tab.taskId === "a" && !tab.workspaceIdentity)!;
    useOpenTaskTabsStore.getState().close(localA.key);
    assert.equal(hasClearedDraft(aKey), false);
    assert.equal(hasClearedDraft(remoteKey), true, "same path, other identity: untouched");
    assert.equal(hasClearedDraft(bKey), true);
    assert.equal(hasClearedDraft(draftKey), true, "the new-task draft keeps its slot");

    // Archive or delete forgets the tab.
    const localB = useOpenTaskTabsStore.getState().tabs.find((tab) => tab.taskId === "b")!;
    useOpenTaskTabsStore.getState().forget(localB.key);
    assert.equal(hasClearedDraft(bKey), false);

    // Selecting another task without closing anything changes nothing.
    useOpenTaskTabsStore.getState().open({ taskId: "c", ...local });
    assert.equal(hasClearedDraft(remoteKey), true);
  } finally {
    stop();
  }
});

test("renderedSelectionToMarkdown keeps formatting and drops controls", () => {
  const dom = new JSDOM("<!doctype html><body></body>");
  const fragment = (html: string) => {
    const template = dom.window.document.createElement("template");
    template.innerHTML = html;
    return template.content;
  };
  assert.equal(
    renderedSelectionToMarkdown(fragment('<p>The <strong>answer</strong> is <code>forty-two</code>, see <a href="https://example.com/a">the docs</a>.</p>'), 8000),
    "The **answer** is `forty-two`, see [the docs](https://example.com/a).",
  );
  assert.equal(
    renderedSelectionToMarkdown(fragment("<h2>Steps</h2><ol><li>one</li><li><em>two</em></li></ol><ul><li>x</li></ul>"), 8000),
    "## Steps\n\n1. one\n2. *two*\n\n- x",
  );
  assert.equal(
    renderedSelectionToMarkdown(fragment('<div><button>Copy</button><pre><code class="language-ts">const a = 1;\n  return a;\n</code></pre></div>'), 8000),
    "```ts\nconst a = 1;\n  return a;\n```",
  );
  assert.equal(
    renderedSelectionToMarkdown(fragment('see <button type="button" data-markdown-href="https://example.com/b" title="https://example.com/b">the docs</button>.'), 8000),
    "see [the docs](https://example.com/b).",
    "transcript links are buttons carrying their target",
  );
  assert.equal(renderedSelectionToMarkdown(fragment('<a href="javascript:alert(1)">x</a> plain'), 8000), null, "unsafe link only: plain text is quoted");
  assert.equal(renderedSelectionToMarkdown(fragment("<p>just text</p>"), 8000), null);
  assert.equal(renderedSelectionToMarkdown(fragment('<span aria-hidden="true"><b>hidden</b></span>plain'), 8000), null);
  assert.equal(renderedSelectionToMarkdown(fragment(`<b>${"x".repeat(50)}</b>`), 20), null, "over the limit: plain text");
  assert.equal(renderedSelectionToMarkdown(fragment("<blockquote><p>inner</p></blockquote>"), 8000), "> inner");
});
