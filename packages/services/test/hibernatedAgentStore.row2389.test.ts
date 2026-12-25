// Run with: node --import tsx --test packages/services/test/hibernatedAgentStore.row2389.test.ts
// Row 2389: the Local Host keeps hibernation records for both the UI and the Herd CLI.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHibernatedAgentStore, HIBERNATED_AGENT_MAX_RECORDS } from "../src/terminal/hibernatedAgentStore.js";
import type { HibernatedAgentPane } from "@orvlet/shared";

function pane(id: string, at = 1_760_000_000_000): HibernatedAgentPane {
  return {
    id,
    workspaceKey: "/work/api",
    cwd: "/work/api",
    agentId: "claude-code",
    label: "Claude Code",
    sessionId: "11111111-2222-3333-4444-555555555555",
    scrollback: "CLAUDE-READY-2389\r\n",
    hibernatedAt: at,
  };
}

test("records survive a new store, are taken once and cap their number", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-hibernated-store-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "terminal", "hibernated-agents.json");

  const first = createHibernatedAgentStore({ filePath });
  assert.deepEqual(await first.list(), []);
  await first.save(pane("one"));
  await first.save(pane("two"));
  assert.deepEqual((await first.list()).map((entry) => entry.id), ["two", "one"]);
  assert.equal((await stat(filePath)).mode & 0o777, 0o600);

  // A Host restart reads the same records.
  const second = createHibernatedAgentStore({ filePath });
  assert.deepEqual((await second.list()).map((entry) => entry.id), ["two", "one"]);
  assert.equal((await second.take("one"))?.sessionId, "11111111-2222-3333-4444-555555555555");
  assert.equal(await second.take("one"), undefined);
  assert.deepEqual((await createHibernatedAgentStore({ filePath }).list()).map((entry) => entry.id), ["two"]);

  for (let index = 0; index < HIBERNATED_AGENT_MAX_RECORDS + 4; index += 1) {
    await second.save(pane(`many-${index}`, 1_760_000_000_000 + index));
  }
  const listed = await second.list();
  assert.equal(listed.length, HIBERNATED_AGENT_MAX_RECORDS);
  assert.equal(listed[0]?.id, `many-${HIBERNATED_AGENT_MAX_RECORDS + 3}`);
  const raw = JSON.parse(await readFile(filePath, "utf8")) as { v: number; panes: unknown[] };
  assert.equal(raw.v, 1);
  assert.equal(raw.panes.length, HIBERNATED_AGENT_MAX_RECORDS);
});

test("a corrupt file resets instead of failing every wake", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-hibernated-corrupt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "hibernated-agents.json");
  await import("node:fs/promises").then(({ writeFile }) => writeFile(filePath, "{not json"));
  const warnings: string[] = [];
  const store = createHibernatedAgentStore({ filePath, onError: (message) => warnings.push(message) });
  assert.deepEqual(await store.list(), []);
  assert.equal(warnings.length, 1);
  await store.save(pane("fresh"));
  assert.deepEqual((await store.list()).map((entry) => entry.id), ["fresh"]);
});
