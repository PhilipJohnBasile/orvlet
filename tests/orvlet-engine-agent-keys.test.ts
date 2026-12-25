// Run with: pnpm exec tsx --test tests/orvlet-engine-agent-keys.test.ts
// Orvlet Engine agent keys, TypeScript side (specs/agent-launchers.md, "The Orvlet Engine (agent
// keys)"): key format, the sealed store (mint, list, reveal, revoke), fail closed without OS
// encryption, and the hash-only engine payload. The engine side is not built yet.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { isOrvletAgentKey } from "../packages/shared/src/orvlet-engine-agent-keys.ts";
import {
  createOrvletEngineAgentKeys,
  generateAgentKey,
  hashAgentKey,
} from "../packages/desktop/src/main/orvletEngineAgentKeys.ts";

const sealing = {
  encrypt: async (plain: string) => `sealed:${Buffer.from(plain).toString("base64")}`,
  decrypt: async (sealed: string) => Buffer.from(sealed.slice("sealed:".length), "base64").toString(),
};

async function withFile(body: (path: string) => Promise<void>) {
  const base = await mkdtemp(join(tmpdir(), "orvlet-agent-keys-"));
  try {
    await body(join(base, "v2", "engine-agent-keys.json"));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("keys: format and hash", () => {
  const key = generateAgentKey();
  assert.equal(isOrvletAgentKey(key), true);
  assert.notEqual(generateAgentKey(), key);
  assert.equal(isOrvletAgentKey("orvlet-lan-" + "a".repeat(64)), false);
  assert.match(hashAgentKey(key), /^[0-9a-f]{64}$/);
});

test("mint, list, reveal and revoke; the file holds only sealed keys and hashes", async () => {
  await withFile(async (path) => {
    const changes: unknown[] = [];
    const store = createOrvletEngineAgentKeys({ filePath: path, encryption: sealing, now: () => 42, onChange: (params) => changes.push(params) });
    const first = await store.mint({ targetId: "opencode", label: "OpenCode" });
    const second = await store.mint({ targetId: "codex", label: "Codex" });
    assert.equal(isOrvletAgentKey(first.key), true);
    const text = await readFile(path, "utf8");
    assert.equal(text.includes(first.key), false, "the plain key is never written");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(await store.list(), [
      { id: first.id, targetId: "opencode", label: "OpenCode", createdAt: 42 },
      { id: second.id, targetId: "codex", label: "Codex", createdAt: 42 },
    ]);
    assert.equal(await store.reveal(first.id), first.key);
    assert.deepEqual(await store.engineParams(), {
      keys: [
        { id: first.id, sha256: hashAgentKey(first.key) },
        { id: second.id, sha256: hashAgentKey(second.key) },
      ],
    });
    assert.equal(JSON.stringify(await store.engineParams()).includes(first.key), false, "the engine gets hashes only");
    assert.equal(await store.revoke(first.id), true);
    assert.equal(await store.revoke(first.id), false);
    await assert.rejects(store.reveal(first.id), /revoked/);
    assert.equal(changes.length, 3, "every mint and revoke tells the engine");
    assert.deepEqual(changes.at(-1), { keys: [{ id: second.id, sha256: hashAgentKey(second.key) }] });
  });
});

test("fails closed without OS encryption, and never overwrites an unreadable file", async () => {
  await withFile(async (path) => {
    const broken = createOrvletEngineAgentKeys({
      filePath: path,
      encryption: { encrypt: async () => "x", decrypt: async () => "y" },
    });
    await assert.rejects(broken.mint({ targetId: "pi", label: "Pi" }), /OS credential storage is unavailable/);
    const unavailable = createOrvletEngineAgentKeys({
      filePath: path,
      encryption: { encrypt: async () => Promise.reject(new Error("safeStorage unavailable")), decrypt: async () => "" },
    });
    await assert.rejects(unavailable.mint({ targetId: "pi", label: "Pi" }), /unavailable/);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "{ nope");
    const store = createOrvletEngineAgentKeys({ filePath: path, encryption: sealing });
    await assert.rejects(store.mint({ targetId: "pi", label: "Pi" }), /cannot be read/);
    assert.equal(await readFile(path, "utf8"), "{ nope");
  });
});
