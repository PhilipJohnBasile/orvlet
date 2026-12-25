// Row 470: an agent target reuses one sealed Engine key until it is explicitly revoked.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOrvletEngineAgentKeys } from "../packages/desktop/src/main/orvletEngineAgentKeys.ts";

const encryption = {
  encrypt: async (plain: string) => `sealed:${Buffer.from(plain).toString("base64")}`,
  decrypt: async (sealed: string) => Buffer.from(sealed.slice("sealed:".length), "base64").toString(),
};

test("engine agent keys are reused by target and target revocation updates the engine hash set", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-engine-agent-target-"));
  const filePath = join(directory, "engine-agent-keys.json");
  const changes: Array<{ keys: Array<{ id: string; sha256: string }> }> = [];
  try {
    const store = createOrvletEngineAgentKeys({
      filePath,
      encryption,
      now: () => 42,
      onChange: async (params) => {
        await Promise.resolve();
        changes.push(params);
      },
    });

    const first = await store.ensure({ targetId: "opencode", label: "OpenCode" });
    const reused = await store.ensure({ targetId: "opencode", label: "OpenCode" });
    const secondTarget = await store.ensure({ targetId: "codex", label: "Codex" });

    assert.deepEqual(reused, first);
    assert.notEqual(secondTarget.id, first.id);
    assert.equal(changes.length, 2, "only new keys change the engine allowlist");
    const persisted = await readFile(filePath, "utf8");
    assert.equal(persisted.includes(first.key), false);
    assert.equal(persisted.includes(secondTarget.key), false);

    assert.equal(await store.revokeTarget("opencode"), 1);
    assert.equal(await store.revokeTarget("opencode"), 0);
    assert.deepEqual(await store.list(), [
      { id: secondTarget.id, targetId: "codex", label: "Codex", createdAt: 42 },
    ]);
    assert.deepEqual(changes.at(-1), await store.engineParams());
    await assert.rejects(store.reveal(first.id), /revoked/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
