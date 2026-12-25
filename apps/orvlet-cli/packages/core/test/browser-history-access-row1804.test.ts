// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/browser-history-access-row1804.test.ts
// Row 1804 (specs/browser-memory.md, "The agent"): when a task needs a page the user visited earlier,
// the agent asks for access to the built-in browser history, and the history is searched only after
// the user approves. Real tool executor and permission service; the store is a real folder.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBrowserMemorySearchToolEntry } from "../src/tool/handlers/browser-memory-search.ts";
import { executor, errorText, withLayout } from "./support-perms2-harness.ts";

async function store() {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-history-"));
  await mkdir(dir, { recursive: true });
  const origin = "https://docs.example.com";
  await writeFile(join(dir, "policy.json"), JSON.stringify({ enabled: true, sites: [origin], retentionDays: 30 }));
  await writeFile(
    join(dir, "entries.jsonl"),
    `${JSON.stringify({ id: "p1", visitedAt: Date.now() - 1000, origin, url: `${origin}/guide/install`, title: "Install guide", excerpt: "Run the installer and restart." })}\n`,
  );
  return dir;
}

test("every mode asks first, the history is not touched before the answer, and Deny leaves it unread", async () => {
  const dir = await store();
  try {
    await withLayout(async (layout) => {
      let reads = 0;
      const entry = createBrowserMemorySearchToolEntry({
        storeDir: () => {
          reads += 1;
          return dir;
        },
      });
      for (const mode of ["build", "edit", "yolo", "turbo"] as const) {
        reads = 0;
        const denied = executor(layout, { mode, extraEntries: [entry], answer: () => ({ decision: "deny", reason: "no" }) });
        const result = await denied.run("BrowserMemorySearch", { query: "install" });
        if (mode === "turbo") {
          // Turbo is the user's choice not to be asked at all (specs/command-sandbox.md, "Turbo").
          continue;
        }
        assert.equal(result.success, false, mode);
        assert.equal(denied.requests.length, 1, `${mode}: the user was asked`);
        assert.equal(denied.requests[0]!.toolName, "BrowserMemorySearch", mode);
        assert.equal(denied.requests[0]!.optionsPolicy, "no-always-allow", mode);
        assert.equal(reads, 0, `${mode}: nothing was read before approval`);
      }
      // An allow rule does not replace the ask: the history is personal.
      reads = 0;
      const ruled = executor(layout, {
        mode: "build",
        extraEntries: [entry],
        rules: { version: 1, allow: [{ toolName: "BrowserMemorySearch" }] },
        answer: () => ({ decision: "deny", reason: "no" }),
      });
      await ruled.run("BrowserMemorySearch", { query: "install" });
      assert.equal(ruled.requests.length, 1);
      assert.equal(reads, 0);
      // Approval: now it searches, once per approval.
      reads = 0;
      const approved = executor(layout, { mode: "yolo", extraEntries: [entry] });
      const found = await approved.run("BrowserMemorySearch", { query: "install" });
      assert.equal(found.success, true);
      assert.match(errorText(found), /Install guide/u);
      assert.ok(reads > 0, "searched after approval");
      assert.equal(approved.requests.length, 1);
      await approved.run("BrowserMemorySearch", { query: "install" });
      assert.equal(approved.requests.length, 2, "the next search asks again");
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the tool tells the model to use it when a task needs a page visited earlier, and that approval comes first", () => {
  const entry = createBrowserMemorySearchToolEntry({ storeDir: () => "/nonexistent" });
  assert.match(entry.metadata.description, /task needs a page the user visited earlier/u);
  assert.match(entry.metadata.description, /asks the user to approve access to their browser history first/u);
});
