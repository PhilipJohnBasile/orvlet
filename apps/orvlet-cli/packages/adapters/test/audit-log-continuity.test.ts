// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/audit-log-continuity.test.ts
// specs/audit-log-secure-enclave-v153.md and specs/audit-log.md (row 1291 verifier findings): an
// entry is never dropped, even when other processes keep appending while the Host signs it (it is
// stored unsigned, keeping the chain continuous), and verification reports every problem in the
// log, so one unsigned entry cannot hide a later change.
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { AuditEntryInput } from "@orvlet/contracts";
import {
  appendAuditEntry,
  auditKeyId,
  setAuditHeadListener,
  setAuditSigningKeyProvider,
} from "../src/storage/session-store/repositories/audit-log.ts";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.ts";

function p256() {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicKeyDer = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return { privateKey, publicKeyDer, keyId: auditKeyId(publicKeyDer) };
}

const entry = (index: number, extra: Partial<AuditEntryInput> = {}): AuditEntryInput => ({
  time: 1_000 + index,
  sessionId: "s",
  workspacePath: "/srv/app",
  workspaceIdentity: "ssh://build-host/srv/app",
  remoteSessionId: "remote-7",
  kind: index % 2 ? "execution" : "approval",
  toolName: "Bash",
  toolCallId: `c${index}`,
  outcome: index % 2 ? "completed" : "allowed",
  inputDigest: "a".repeat(64),
  ...extra,
});

async function withStore(run: (context: { store: SqliteSessionStore; dbPath: string }) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-audit-continuity-"));
  const dbPath = join(dir, "db.sqlite");
  const store = await SqliteSessionStore.openStartup({ dbPath });
  try {
    await run({ store, dbPath });
  } finally {
    setAuditSigningKeyProvider(undefined);
    setAuditHeadListener(undefined);
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

function useHardwareKey(key: ReturnType<typeof p256>, signHook: (hash: Uint8Array) => string | undefined = () => undefined) {
  setAuditSigningKeyProvider(async () => ({
    backend: "secure-enclave-p256",
    keyId: key.keyId,
    publicKeyDer: key.publicKeyDer,
    retiredKeys: [],
    sign: async (hash) => {
      const failure = signHook(hash);
      if (failure) throw new Error(failure);
      return sign("sha256", Buffer.from(hash), key.privateKey as KeyObject);
    },
  }));
}

test("an entry that keeps losing the head race is stored unsigned, never dropped", async () => {
  await withStore(async ({ store, dbPath }) => {
    const key = p256();
    let raced = 0;
    useHardwareKey(key, () => {
      // Another agent process appends between every hash and insert.
      raced += 1;
      const other = new DatabaseSync(dbPath);
      try {
        appendAuditEntry(other, entry(100 + raced, { sessionId: "other-process" }), undefined);
      } finally {
        other.close();
      }
      return undefined;
    });
    const result = await store.appendAuditEntry(entry(0));
    assert.match((result as { unsignedReason?: string } | undefined)?.unsignedReason ?? "", /kept changing/u);
    const listed = (await store.listAuditEntries({ limit: 50 })).reverse();
    const mine = listed.filter((item) => item.sessionId === "s");
    assert.equal(mine.length, 1, "the entry is stored exactly once");
    assert.equal(mine[0]?.signature, undefined);
    assert.equal(mine[0]?.keyId, undefined);
    assert.equal(mine[0]?.seq, listed.at(-1)?.seq, "it is appended at the head");
    const info = await store.auditSigningInfo();
    assert.match(info.notice ?? "", /kept changing/u);
    const chain = await store.verifyAuditLog({ [key.keyId]: key.publicKeyDer });
    assert.equal(chain.ok, true, "the chain stays continuous");
    assert.equal(chain.unsigned, listed.length);
    const strict = await store.verifyAuditLog({ [key.keyId]: key.publicKeyDer }, { strict: true });
    assert.equal(strict.ok, false, "strict verification shows the unsigned entry");
    assert.ok(strict.problems?.some((problem) => problem.seq === mine[0]?.seq && /not signed/u.test(problem.problem)));
  });
});

test("an unsigned entry does not hide a later change: every problem is reported", async () => {
  await withStore(async ({ store, dbPath }) => {
    const key = p256();
    let failNext = false;
    useHardwareKey(key, () => (failNext ? "Secure Enclave signing is unavailable on this host: test. New entries are not signed." : undefined));
    for (let index = 0; index < 6; index += 1) {
      failNext = index === 1;
      await store.appendAuditEntry(entry(index));
    }
    const keys = { [key.keyId]: key.publicKeyDer };
    const clean = await store.verifyAuditLog(keys, { strict: true, keyOrder: [key.keyId] });
    assert.equal(clean.ok, false);
    assert.equal(clean.firstInvalidSeq, 2);
    assert.deepEqual(clean.problems?.map((problem) => problem.seq), [2]);
    assert.equal(clean.problemCount, 1);

    const db = new DatabaseSync(dbPath);
    try {
      // Changed after the unsigned entry: entry 4's outcome, and entry 6 removed.
      db.prepare("update audit_log set outcome = 'denied' where seq = 4").run();
      db.exec("delete from audit_log where seq = 5");
    } finally {
      db.close();
    }
    const strict = await store.verifyAuditLog(keys, { strict: true, keyOrder: [key.keyId] });
    assert.equal(strict.ok, false);
    assert.equal(strict.firstInvalidSeq, 2, "the first problem is still named first");
    assert.match(strict.problem ?? "", /not signed/u);
    assert.deepEqual(
      strict.problems?.map((problem) => problem.seq),
      [2, 4, 6],
      JSON.stringify(strict.problems),
    );
    assert.match(strict.problems?.[1]?.problem ?? "", /changed after it was written/u);
    assert.match(strict.problems?.[2]?.problem ?? "", /Entry 5 is missing/u);
    assert.equal(strict.problemCount, 3);
    assert.equal(strict.checked, 5, "every remaining entry was checked");
    assert.equal(strict.headSeq, 6);

    // Without strict mode the unsigned entry is counted, and the later changes still fail.
    const loose = await store.verifyAuditLog(keys);
    assert.equal(loose.ok, false);
    assert.equal(loose.firstInvalidSeq, 4);
    assert.deepEqual(loose.problems?.map((problem) => problem.seq), [4, 6]);
  });
});
