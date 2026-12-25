// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/design-gate-customization.row2047.test.ts
// specs/design-gate.md (row 2047): the agent reads the design gate setting when a task starts: on without a
// file, off only when the file says so, on again for an unreadable file.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadAgentCustomization } from "../src/app/agent-customization.ts";

async function load(content?: string) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-design-gate-"));
  try {
    if (content !== undefined) await writeFile(join(root, "design-gate.json"), content, "utf8");
    return await loadAgentCustomization({ storageRoot: root, workspacePath: root, env: { HOME: root } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("the design gate is on without a file and off only when the file says so", async () => {
  assert.equal((await load()).designGateEnabled, true);
  assert.equal((await load(JSON.stringify({ version: 1 }))).designGateEnabled, true);
  assert.equal((await load(JSON.stringify({ version: 1, enabled: false }))).designGateEnabled, false);
  assert.equal((await load("{broken")).designGateEnabled, true, "an unreadable file means the default");
});
