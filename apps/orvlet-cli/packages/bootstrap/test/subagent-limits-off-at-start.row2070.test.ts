// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/subagent-limits-off-at-start.row2070.test.ts
// specs/subagent-limits.md: a task that starts while subagents are off does not offer the Agent tool.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SUBAGENT_LIMITS_FILE_NAME } from "@orvlet/shared/subagent-limits";
import { loadAgentCustomization } from "../src/app/agent-customization.js";

async function load(file?: unknown) {
  const storageRoot = await mkdtemp(join(tmpdir(), "orvlet-limits-"));
  try {
    if (file !== undefined) await writeFile(join(storageRoot, SUBAGENT_LIMITS_FILE_NAME), JSON.stringify(file));
    return await loadAgentCustomization({ storageRoot, workspacePath: "/w", env: {} });
  } finally {
    await rm(storageRoot, { recursive: true, force: true });
  }
}

test("offAtStart is false without a file and when subagents are allowed", async () => {
  assert.equal((await load()).subagentLimits?.offAtStart, false);
  assert.equal((await load({ version: 1, global: { allowed: true } })).subagentLimits?.offAtStart, false);
});

test("offAtStart is true when subagents are off globally", async () => {
  assert.equal((await load({ version: 1, global: { allowed: false } })).subagentLimits?.offAtStart, true);
});
