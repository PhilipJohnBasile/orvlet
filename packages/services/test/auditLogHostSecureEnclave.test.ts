// Run with: pnpm exec tsx --test packages/services/test/auditLogHostSecureEnclave.test.ts (needs the built CLI)
// specs/audit-log-secure-enclave-v153.md: the Host's agent service starts a real agent process (the
// built CLI over stdio). The Host holds a Secure Enclave P-256 key (a software P-256 key stands in
// here) and a retired Ed25519 key. The agent receives only public keys over its private pipe,
// `audit/list` reports the hardware backend and the retired key, `audit/verify` accepts Ed25519
// entries followed by P-256 entries, and fails when the retired key signs after the rotation.
import assert from "node:assert/strict";
import { createHash, createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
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

const keyIdOf = (der: Uint8Array) => createHash("sha256").update(der).digest("hex").slice(0, 16);
const retired = generateKeyPairSync("ed25519").privateKey;
const retiredDer = createPublicKey(retired).export({ format: "der", type: "spki" });
const retiredId = keyIdOf(retiredDer);
const enclave = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
const enclaveDer = createPublicKey(enclave).export({ format: "der", type: "spki" });
const enclaveId = keyIdOf(enclaveDer);

let home: string;
let workspace: string;
let service: ReturnType<typeof createOrvletAgentService>;
const signRequests: string[] = [];
const credentials = new Map<string, string>();
const anchorStore = createAuditAnchorStore(
  {
    load: async (key: string) => credentials.get(key) ?? null,
    save: async (key: string, value: string) => {
      credentials.set(key, value);
    },
  },
  { get: async () => ({ keyId: enclaveId, publicKeyDer: enclaveDer, retired: [{ keyId: retiredId, publicKeyDer: retiredDer }] }) },
);

before(async () => {
  if (skip) return;
  home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-audit-host-se-")));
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
    resolveAuditSigningKey: async () => ({
      backend: "secure-enclave-p256",
      keyId: enclaveId,
      publicKeyDer: enclaveDer,
      retired: [{ keyId: retiredId, publicKeyDer: retiredDer }],
    }),
    signAuditHash: async (keyId, hash) => {
      signRequests.push(keyId);
      return sign("sha256", Buffer.from(hash), enclave);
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

/** Appends entries with the store's hash rules: Ed25519 (retired key) or ECDSA P-256. */
function seed(dbPath: string, keys: Array<{ key: KeyObject; keyId: string }>) {
  const db = new DatabaseSync(dbPath);
  let head = { seq: 0, hash: "", keyId: "", signature: "" };
  try {
    db.exec("delete from audit_log");
    let prevHash = "0".repeat(64);
    keys.forEach(({ key, keyId }, index) => {
      const seq = index + 1;
      const fields = [seq, 1_790_000_000_000 + seq, "sess", workspace, workspace, null, "execution", "Bash", `call_${seq}`, "completed", null, keyId];
      const hash = createHash("sha256").update(`${prevHash}\n${JSON.stringify(fields)}`).digest("hex");
      const algorithm = key.asymmetricKeyType === "ed25519" ? null : "sha256";
      const signature = sign(algorithm, Buffer.from(hash, "hex"), key).toString("base64");
      db.prepare(
        `insert into audit_log (seq, time, session_id, workspace_path, workspace_identity, remote_session_id,
           kind, tool_name, tool_call_id, outcome, input_digest, prev_hash, hash, key_id, signature)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(seq, 1_790_000_000_000 + seq, "sess", workspace, workspace, null, "execution", "Bash", `call_${seq}`, "completed", null, prevHash, hash, keyId, signature);
      prevHash = hash;
      head = { seq, hash, keyId, signature };
    });
  } finally {
    db.close();
  }
  return head;
}

test("the agent gets only public keys and verifies a rotated, Secure Enclave-signed log", { skip, timeout: 120_000 }, async () => {
  const target = { workspacePath: workspace };
  const listed = await service.listAuditLog({ ...target, limit: 10 });
  assert.equal(listed.keyId, enclaveId);
  assert.equal(listed.publicKey, Buffer.from(enclaveDer).toString("base64"));
  assert.equal(listed.signingBackend, "secure-enclave-p256");
  assert.equal(listed.signingNotice, undefined);
  assert.deepEqual(listed.retiredKeys, [{ keyId: retiredId, publicKey: Buffer.from(retiredDer).toString("base64") }]);

  const dbPath = await findDatabase(home);
  assert.ok(dbPath, "the agent created its session store");
  const old = { key: retired, keyId: retiredId };
  const current = { key: enclave, keyId: enclaveId };
  // The agent reports the P-256-signed head to its Host after the append.
  assert.equal(await anchorStore.record(seed(dbPath, [old, old, current, current])), true);
  const verified = await service.verifyAuditLog(target);
  assert.equal(verified.ok, true, JSON.stringify(verified));
  assert.equal(verified.signed, 4);
  assert.equal(verified.signingBackend, "secure-enclave-p256");
  assert.equal(verified.anchoredSeq, 4);

  seed(dbPath, [old, current, old]);
  const late = await service.verifyAuditLog(target);
  assert.equal(late.ok, false);
  assert.equal(late.firstInvalidSeq, 3);
  assert.match(late.problem ?? "", /retired key/u);
  assert.deepEqual(signRequests, [], "nothing was signed without an append");
});
