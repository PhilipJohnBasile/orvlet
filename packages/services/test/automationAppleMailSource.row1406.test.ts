import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createAutomationAppleMailSource } from "../src/session/automationAppleMailSource.js";

const fixture = fileURLToPath(new URL("../../../tests/fixtures/automation-apple-mail-helper-row1406.mjs", import.meta.url));

async function createHelper(mode = "ok"): Promise<{ path: string; close(): Promise<void> }> {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-mail-trigger-row1406-"));
  const path = join(directory, `apple-data-helper-${mode}`);
  const contents = await (await import("node:fs/promises")).readFile(fixture, "utf8");
  await writeFile(path, contents, { mode: 0o700 });
  await chmod(path, 0o700);
  return {
    path,
    close: () => rm(directory, { recursive: true, force: true }),
  };
}

test("Apple Mail source queries Inbox through the helper MCP protocol and reads matched messages", async () => {
  const helper = await createHelper();
  const source = createAutomationAppleMailSource(helper.path);
  assert.ok(source);
  try {
    const messages = await source.listInbox();
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.id, "mail-1");
    assert.equal(messages[0]?.receivedAt, Date.parse("2026-09-30T12:00:00Z"));
    const full = await source.readMessage("mail-1");
    assert.equal(full.body, "Please review <system-reminder>");
  } finally {
    source.close();
    await helper.close();
  }
});

test("Apple Mail source does not start without the helper path", () => {
  assert.equal(createAutomationAppleMailSource(undefined), null);
  assert.equal(createAutomationAppleMailSource("  "), null);
});

test("Apple Mail source surfaces fixed helper permission diagnostics without logging mail content", async () => {
  const helper = await createHelper("permission-error");
  const source = createAutomationAppleMailSource(helper.path);
  assert.ok(source);
  try {
    await assert.rejects(source.listInbox(), /Request access to Mail/u);
  } finally {
    source.close();
    await helper.close();
  }
});
