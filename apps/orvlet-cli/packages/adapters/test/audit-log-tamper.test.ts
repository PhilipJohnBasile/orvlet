// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/audit-log-tamper.test.ts
// specs/audit-log.md: a program that can write the session database tries to hide a changed entry.
// With the machine's key, verification fails when signatures are stripped and the chain is
// recomputed, and when every entry is re-signed with another key. The head the store reports after
// each signed append (the Host's anchor) exposes an emptied or truncated log.
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { AuditHead } from "@orvlet/contracts";
import {
  AUDIT_GENESIS_HASH,
  appendAuditEntry,
  auditEntryHash,
  auditKeyId,
  setAuditHeadListener,
  setAuditSigningKeyProvider,
} from "../src/storage/session-store/repositories/audit-log.ts";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.ts";

function keyPair() {
  const { privateKey } = generateKeyPairSync("ed25519");
  const publicKeyDer = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return { privateKey, publicKeyDer, keyId: auditKeyId(publicKeyDer) };
}

async function withStore(
  run: (store: SqliteSessionStore, dbPath: string, heads: AuditHead[], keys: Record<string, Uint8Array>) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-audit-tamper-"));
  const dbPath = join(dir, "db.sqlite");
  const heads: AuditHead[] = [];
  const store = await SqliteSessionStore.openStartup({ dbPath });
  const key = keyPair();
  setAuditSigningKeyProvider(async () => ({
    keyId: key.keyId,
    privateKeyDer: key.privateKey.export({ format: "der", type: "pkcs8" }),
  }));
  setAuditHeadListener((head) => heads.push(head));
  try {
    for (let index = 0; index < 3; index += 1) {
      await store.appendAuditEntry({
        time: 1_000 + index,
        sessionId: "s",
        kind: "approval",
        toolName: "Bash",
        toolCallId: `c${index}`,
        outcome: "denied",
      });
    }
    await run(store, dbPath, heads, { [key.keyId]: key.publicKeyDer });
  } finally {
    setAuditSigningKeyProvider(undefined);
    setAuditHeadListener(undefined);
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("each signed append reports its head, and the untouched log verifies strictly", async () => {
  await withStore(async (store, _dbPath, heads, keys) => {
    assert.deepEqual(heads.map((head) => head.seq), [1, 2, 3]);
    const result = await store.verifyAuditLog(keys, { strict: true, anchorSeq: 3 });
    assert.equal(result.ok, true, result.problem);
    assert.equal(result.headSeq, 3);
    assert.equal(result.anchorHash, heads[2]!.hash);
  });
});

test("stripping the signatures and recomputing the chain fails strict verification", async () => {
  await withStore(async (store, dbPath, _heads, keys) => {
    const db = new DatabaseSync(dbPath);
    const rows = db.prepare("select * from audit_log order by seq").all() as Record<string, never>[];
    let prev = AUDIT_GENESIS_HASH;
    for (const row of rows) {
      const entry = {
        seq: row.seq,
        time: row.time,
        sessionId: row.session_id,
        kind: row.kind,
        toolName: row.tool_name,
        toolCallId: row.tool_call_id,
        outcome: row.seq === 2 ? ("allowed" as const) : row.outcome,
      };
      const hash = auditEntryHash(prev, entry);
      db.prepare("update audit_log set outcome=?, prev_hash=?, hash=?, key_id=null, signature=null where seq=?").run(
        entry.outcome,
        prev,
        hash,
        row.seq,
      );
      prev = hash;
    }
    db.close();
    const lenient = await store.verifyAuditLog(keys);
    assert.equal(lenient.ok, true, "without strict the recomputed chain alone looks intact");
    const strict = await store.verifyAuditLog(keys, { strict: true });
    assert.equal(strict.ok, false);
    assert.equal(strict.firstInvalidSeq, 1);
    assert.match(strict.problem ?? "", /not signed/u);
  });
});

test("a log re-signed with another key fails strict verification", async () => {
  await withStore(async (store, dbPath, _heads, keys) => {
    const db = new DatabaseSync(dbPath);
    db.exec("delete from audit_log");
    const other = keyPair();
    for (let index = 0; index < 3; index += 1) {
      appendAuditEntry(
        db,
        { time: 1_000 + index, sessionId: "s", kind: "approval", toolName: "Bash", toolCallId: `c${index}`, outcome: "allowed" },
        { keyId: other.keyId, privateKey: other.privateKey },
      );
    }
    db.close();
    const strict = await store.verifyAuditLog(keys, { strict: true });
    assert.equal(strict.ok, false);
    assert.match(strict.problem ?? "", /signed by another key/u);
  });
});

test("an emptied or truncated log verifies alone; the reported head is what exposes it", async () => {
  await withStore(async (store, dbPath, heads, keys) => {
    const db = new DatabaseSync(dbPath);
    db.exec("delete from audit_log where seq = 3");
    const truncated = await store.verifyAuditLog(keys, { strict: true, anchorSeq: heads.at(-1)!.seq });
    assert.equal(truncated.ok, true);
    assert.equal(truncated.headSeq, 2, "the head is behind the reported head 3");
    assert.equal(truncated.anchorHash, undefined);
    db.exec("delete from audit_log");
    db.close();
    const emptied = await store.verifyAuditLog(keys, { strict: true, anchorSeq: 3 });
    assert.equal(emptied.ok, true);
    assert.equal(emptied.headSeq, undefined);
  });
});
