// Run with: pnpm exec tsx --test packages/services/test/auditLogHost.test.ts (needs the built CLI)
// specs/audit-log.md: the Host's agent service starts a real agent process (the built CLI over
// stdio) in an isolated home. The agent asks this Host for the audit signing key over its private
// pipe, `audit/list` returns entries recorded for a remote SSH session with that session's identity,
// `audit/verify` checks them with the Host's key, and a changed entry fails verification.
import assert from "node:assert/strict";
import { createHash, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after, before } from "node:test";
import { createAuditAnchorStore } from "../src/audit/auditSigningKey.js";
import { createOrvletAgentService } from "../src/orvlet-agent/orvletAgentService.js";
import { setDataBaseDir } from "../src/paths.js";

const CLI = resolve(import.meta.dirname, "../../../apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const skip = existsSync(CLI) ? false : "the CLI is not built";

const { privateKey } = generateKeyPairSync("ed25519");
const privateKeyDer = privateKey.export({ format: "der", type: "pkcs8" });
const publicKeyDer = createPublicKey(privateKey).export({ format: "der", type: "spki" });
const keyId = createHash("sha256").update(publicKeyDer).digest("hex").slice(0, 16);

let home: string;
let workspace: string;
let service: ReturnType<typeof createOrvletAgentService>;
let keyRequests = 0;
// The Host's credential store, in memory: holds the audit anchor.
const credentials = new Map<string, string>();
const anchorStore = createAuditAnchorStore(
  {
    load: async (key: string) => credentials.get(key) ?? null,
    save: async (key: string, value: string) => {
      credentials.set(key, value);
    },
  } as never,
  { get: async () => ({ keyId, privateKeyDer, publicKeyDer }) },
);

before(async () => {
  if (skip) return;
  home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-audit-host-")));
  workspace = join(home, "project");
  await mkdir(workspace, { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  setDataBaseDir(home);
  service = createOrvletAgentService({
    commandResolver: () => ({
      command: process.execPath,
      args: [CLI, "app-server", "--stdio"],
      cwd: workspace,
      env: {
        HOME: home,
        USERPROFILE: home,
        ORVLET_DATA_BASE_DIR: home,
        ORVLET_STORAGE_DIR: join(home, ".orvlet"),
        ORVLET_MANAGED_REQUIREMENTS_FILE: join(home, "absent.json"),
      },
    }),
    auditAnchor: anchorStore,
    resolveAuditSigningKey: async () => {
      keyRequests += 1;
      return { keyId, privateKeyDer };
    },
  });
});

after(async () => {
  if (skip) return;
  await service.disposeAllAndWait();
  setDataBaseDir(null);
  await rm(home, { recursive: true, force: true });
});

async function findDatabase(dir: string): Promise<string | undefined> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isFile() && entry.name === "db.sqlite") return path;
    if (entry.isDirectory()) {
      const found = await findDatabase(path);
      if (found) return found;
    }
  }
  return undefined;
}

/** Appends entries the way a remote host's agent records them (same hash and signature rules). */
function seedRemoteEntries(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    let prevHash = "0".repeat(64);
    const rows = [
      { kind: "approval", outcome: "allowed" },
      { kind: "execution", outcome: "completed" },
    ];
    rows.forEach((row, index) => {
      const seq = index + 1;
      const entry = {
        seq,
        time: 1_790_000_000_000 + seq,
        sessionId: "sess_remote",
        workspacePath: "/srv/app",
        workspaceIdentity: "ssh://build-host/srv/app",
        remoteSessionId: "remote-session-7",
        kind: row.kind,
        toolName: "Bash",
        toolCallId: "call_remote",
        outcome: row.outcome,
        inputDigest: "a".repeat(64),
      };
      const fields = [
        entry.seq, entry.time, entry.sessionId, entry.workspacePath, entry.workspaceIdentity,
        entry.remoteSessionId, entry.kind, entry.toolName, entry.toolCallId, entry.outcome,
        entry.inputDigest, keyId,
      ];
      const hash = createHash("sha256").update(`${prevHash}\n${JSON.stringify(fields)}`).digest("hex");
      const signature = sign(null, Buffer.from(hash, "hex"), privateKey).toString("base64");
      db.prepare(
        `insert into audit_log (seq, time, session_id, workspace_path, workspace_identity, remote_session_id,
           kind, tool_name, tool_call_id, outcome, input_digest, prev_hash, hash, key_id, signature)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        entry.seq, entry.time, entry.sessionId, entry.workspacePath, entry.workspaceIdentity,
        entry.remoteSessionId, entry.kind, entry.toolName, entry.toolCallId, entry.outcome,
        entry.inputDigest, prevHash, hash, keyId, signature,
      );
      prevHash = hash;
    });
  } finally {
    db.close();
  }
}

/** The entry's head as the agent reports it to its Host after a signed append. */
function headAt(dbPath: string, seq: number) {
  const db = new DatabaseSync(dbPath);
  try {
    const row = db.prepare("select seq, hash, key_id, signature from audit_log where seq = ?").get(seq) as Record<string, never>;
    return { seq: row.seq as number, hash: row.hash as string, keyId: row.key_id as string, signature: row.signature as string };
  } finally {
    db.close();
  }
}

test("the Host reads, verifies and detects changes in an agent's audit log", { skip, timeout: 120_000 }, async () => {
  const target = { workspacePath: workspace };
  const empty = await service.listAuditLog({ ...target, limit: 10 });
  assert.deepEqual(empty.entries, []);
  assert.equal(empty.keyId, keyId, "the agent got the signing key from this Host");
  assert.equal(empty.publicKey, Buffer.from(publicKeyDer).toString("base64"));
  assert.ok(keyRequests >= 1);

  const dbPath = await findDatabase(home);
  assert.ok(dbPath, "the agent created its session store");
  seedRemoteEntries(dbPath);
  // As the agent reports each signed append.
  await anchorStore.record(headAt(dbPath, 1));
  await anchorStore.record(headAt(dbPath, 2));

  const listed = await service.listAuditLog({ ...target, limit: 10 });
  assert.deepEqual(
    listed.entries.map((entry) => [entry.seq, entry.kind, entry.outcome, entry.workspaceIdentity, entry.remoteSessionId]),
    [
      [2, "execution", "completed", "ssh://build-host/srv/app", "remote-session-7"],
      [1, "approval", "allowed", "ssh://build-host/srv/app", "remote-session-7"],
    ],
  );
  const verified = await service.verifyAuditLog(target);
  assert.equal(verified.ok, true, JSON.stringify(verified));
  assert.equal(verified.signed, 2);
  assert.equal(verified.unverifiedSignatures, 0);

  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("update audit_log set tool_name = 'Read' where seq = 1").run();
  } finally {
    db.close();
  }
  const tampered = await service.verifyAuditLog(target);
  assert.equal(tampered.ok, false);
  assert.equal(tampered.firstInvalidSeq, 1);
});

test("the Host's recorded head exposes removed and replaced entries", { skip, timeout: 120_000 }, async () => {
  const target = { workspacePath: workspace };
  const dbPath = (await findDatabase(home))!;
  const reset = () => {
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("delete from audit_log");
    } finally {
      db.close();
    }
    seedRemoteEntries(dbPath);
  };
  const headOf = (seq: number) => headAt(dbPath, seq);
  reset();
  // As the agent reports after each signed append.
  assert.equal(await anchorStore.record(headOf(1)), true);
  assert.equal(await anchorStore.record(headOf(2)), true);
  assert.equal(await anchorStore.record(headOf(1)), true, "an older head is accepted but does not move the anchor back");
  assert.equal((await anchorStore.get())?.seq, 2);
  assert.equal(
    await anchorStore.record({ ...headOf(2), seq: 5, hash: "f".repeat(64) }),
    false,
    "a head that is not signed with this Host's key is refused",
  );
  assert.equal((await anchorStore.get())?.seq, 2);

  const intact = await service.verifyAuditLog(target);
  assert.equal(intact.ok, true, JSON.stringify(intact));
  assert.equal(intact.anchoredSeq, 2);

  const truncate = new DatabaseSync(dbPath);
  truncate.exec("delete from audit_log where seq = 2");
  truncate.close();
  const truncated = await service.verifyAuditLog(target);
  assert.equal(truncated.ok, false);
  assert.match(truncated.problem ?? "", /newer entries were removed/u);

  // Deleting the Host's record while signed entries remain is detected too.
  reset();
  credentials.delete("storage:audit-anchor");
  const unrecorded = await service.verifyAuditLog(target);
  assert.equal(unrecorded.ok, false, "signed entries without the Host's record fail");
  assert.match(unrecorded.problem ?? "", /no record of its newest entry/u);
  assert.equal(await anchorStore.record(headOf(2)), true);

  const empty = new DatabaseSync(dbPath);
  empty.exec("delete from audit_log");
  empty.close();
  const emptied = await service.verifyAuditLog(target);
  assert.equal(emptied.ok, false, "an emptied log no longer verifies");
  assert.equal(emptied.firstInvalidSeq, 1);
});
