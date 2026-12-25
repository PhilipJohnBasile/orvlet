import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  DEFAULT_BROWSER_SHORTCUTS,
  isValidBrowserShortcut,
  normalizeShortcutUrl,
  createBrowserShortcut,
  filterBrowserShortcuts,
} from "../packages/shared/src/browserShortcuts.js";
import { BrowserShortcutsService } from "../packages/services/src/browser/browserShortcutsService.js";

test("DEFAULT_BROWSER_SHORTCUTS are valid and provide localhost/docs targets", () => {
  assert.ok(DEFAULT_BROWSER_SHORTCUTS.length >= 3);
  for (const shortcut of DEFAULT_BROWSER_SHORTCUTS) {
    assert.equal(isValidBrowserShortcut(shortcut), true);
    assert.ok(shortcut.url.startsWith("http://") || shortcut.url.startsWith("https://"));
  }
});

test("normalizeShortcutUrl handles URLs, ports, and protocols correctly", () => {
  assert.equal(normalizeShortcutUrl("localhost:3000"), "http://localhost:3000");
  assert.equal(normalizeShortcutUrl("127.0.0.1:8080/test"), "http://127.0.0.1:8080/test");
  assert.equal(normalizeShortcutUrl("https://github.com"), "https://github.com");
  assert.equal(normalizeShortcutUrl("example.com"), "https://example.com");
  assert.equal(normalizeShortcutUrl(""), "");
});

test("createBrowserShortcut and filterBrowserShortcuts work as expected", () => {
  const shortcut = createBrowserShortcut({
    title: "Staging Dashboard",
    url: "https://staging.internal",
    category: "Staging",
    description: "Internal dashboard for testing",
  });

  assert.equal(isValidBrowserShortcut(shortcut), true);
  assert.equal(shortcut.title, "Staging Dashboard");
  assert.equal(shortcut.url, "https://staging.internal");
  assert.equal(shortcut.category, "Staging");

  const list = [shortcut, ...DEFAULT_BROWSER_SHORTCUTS];
  const stagingOnly = filterBrowserShortcuts(list, undefined, "Staging");
  assert.equal(stagingOnly.length, 1);
  assert.equal(stagingOnly[0].id, shortcut.id);

  const matched = filterBrowserShortcuts(list, "3000");
  assert.equal(matched.length, 1);
  assert.equal(matched[0].url, "http://localhost:3000");
});

test("BrowserShortcutsService CRUD and persistence to disk", async () => {
  const tempDir = await fs.mkdtemp(join(tmpdir(), "orvlet-shortcuts-test-"));
  const tempFile = join(tempDir, "shortcuts.json");

  try {
    const service = new BrowserShortcutsService({ storageFilePath: tempFile });

    // Initial load returns defaults
    const initial = await service.getShortcuts();
    assert.equal(initial.length, DEFAULT_BROWSER_SHORTCUTS.length);

    // Add a shortcut
    const added = await service.addShortcut({
      title: "API Gateway",
      url: "http://localhost:4000/api",
      category: "Backend",
      description: "Local microservices gateway",
    });

    assert.equal(added.title, "API Gateway");
    const current = await service.getShortcuts();
    assert.equal(current.length, DEFAULT_BROWSER_SHORTCUTS.length + 1);
    assert.equal(current[0].id, added.id);

    // Verify file written to disk
    const diskContent = await fs.readFile(tempFile, "utf8");
    assert.ok(diskContent.includes("API Gateway"));

    // Reload in fresh service instance
    const freshService = new BrowserShortcutsService({ storageFilePath: tempFile });
    const reloaded = await freshService.getShortcuts();
    assert.equal(reloaded.length, current.length);
    assert.equal(reloaded[0].title, "API Gateway");

    // Update shortcut
    const updated = await freshService.updateShortcut(added.id, {
      title: "API Gateway v2",
      description: "Updated description",
    });
    assert.equal(updated.title, "API Gateway v2");
    assert.equal(updated.description, "Updated description");

    // Remove shortcut
    const removed = await freshService.removeShortcut(added.id);
    assert.equal(removed, true);
    const afterRemoval = await freshService.getShortcuts();
    assert.equal(afterRemoval.length, DEFAULT_BROWSER_SHORTCUTS.length);

    // Reset to defaults
    const reset = await freshService.resetToDefaults();
    assert.equal(reset.length, DEFAULT_BROWSER_SHORTCUTS.length);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
