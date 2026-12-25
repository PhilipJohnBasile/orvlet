import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProjectBriefingStore } from "../src/project-briefing/projectBriefingStore.js";

for (const original of ["{broken", "null", '{"version":2,"projects":{}}', '{"version":1,"projects":[]}', '{"version":1,"projects":{"old":"bad"}}']) {
  test(`invalid briefing history remains byte-identical: ${original}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "briefing-history-"));
    const path = join(root, "project-briefing", "last-briefing-v1.json");
    try {
      await mkdir(join(root, "project-briefing"));
      await writeFile(path, original);
      const store = createProjectBriefingStore(() => root);
      await assert.rejects(store.lastBriefingAt("new"), /briefing history/);
      await assert.rejects(store.recordBriefing("new", 200), /briefing history/);
      assert.equal(await readFile(path, "utf8"), original);
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}

test("missing history initializes and preserves independent workspace keys", async () => {
  const root = await mkdtemp(join(tmpdir(), "briefing-history-"));
  try {
    const store = createProjectBriefingStore(() => root);
    assert.equal(await store.lastBriefingAt("constructor"), undefined);
    await store.recordBriefing("remote:a:/same", 100);
    await store.recordBriefing("remote:b:/same", 200);
    await store.recordBriefing("__proto__", 300);
    assert.equal(await store.lastBriefingAt("remote:a:/same"), 100);
    assert.equal(await store.lastBriefingAt("remote:b:/same"), 200);
    assert.equal(await store.lastBriefingAt("__proto__"), 300);
  } finally { await rm(root, { recursive: true, force: true }); }
});
