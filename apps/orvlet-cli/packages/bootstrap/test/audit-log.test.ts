// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/audit-log.test.ts
// specs/audit-log.md: a real app, a real SQLite session store and a scripted loopback model. Tool
// approvals and executions become hash-chained entries signed with an Ed25519 key; the chain
// verifies, a remote session's entries carry its identity, and changing one entry makes
// verification fail (through the store and `orvlet audit verify`).
import assert from "node:assert/strict";
import { generateKeyPairSync, createPublicKey, sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Writable } from "node:stream";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import {
  auditKeyId,
  setAuditSigningKeyProvider,
  SqliteSessionStore,
} from "@orvlet/adapters/storage";
import type { PermissionBrokerRequest, PermissionBrokerResult, WorkspaceId } from "@orvlet/contracts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { runAuditCommand } from "../../cli/src/audit-command.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let dbPath: string;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
const { privateKey } = generateKeyPairSync("ed25519");
const privateKeyDer = privateKey.export({ format: "der", type: "pkcs8" });
const publicKeyDer = createPublicKey(privateKey).export({ format: "der", type: "spki" });
const keyId = auditKeyId(publicKeyDer);

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  dbPath = getSessionDbPath(createConfig({ env: home.env }));
  store = await SqliteSessionStore.openStartup({ dbPath });
  setAuditSigningKeyProvider(async () => ({ keyId, privateKeyDer }));
});

after(async () => {
  setAuditSigningKeyProvider(undefined);
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

function broker(decision: PermissionBrokerResult["decision"]) {
  return {
    requestPermission: async (_request: PermissionBrokerRequest): Promise<PermissionBrokerResult> => ({
      decision,
      reason: decision === "allow" ? "Approved once" : "Denied in the test",
    }),
  };
}

async function runTurn(options: {
  decision: PermissionBrokerResult["decision"];
  command: string;
  runtimeConfig?: Record<string, unknown>;
}) {
  model.script.push(
    { toolCall: { id: `call_${Math.random().toString(36).slice(2)}`, name: "Bash", arguments: { command: options.command, description: "Run it" } } },
    { text: ["Done."] },
  );
  const instance = await createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker: broker(options.decision),
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "build", ...options.runtimeConfig },
  });
  try {
    await instance.submitPrompt({ text: "run it" });
    return instance.sessionId;
  } finally {
    await instance.close();
  }
}

test("an approved and a denied command become signed approval and execution entries", { timeout: 60_000 }, async () => {
  const sessionId = String(await runTurn({ decision: "allow", command: "echo audited > audited.txt" }));
  await runTurn({ decision: "deny", command: "echo refused > refused.txt" });
  const entries = await store.listAuditEntries({ limit: 50 });
  const mine = entries.filter((entry) => entry.sessionId === sessionId).reverse();
  assert.deepEqual(
    mine.map((entry) => [entry.kind, entry.toolName, entry.outcome]),
    [
      ["approval", "Bash", "allowed"],
      ["execution", "Bash", "completed"],
    ],
  );
  assert.ok(entries.some((entry) => entry.kind === "approval" && entry.outcome === "denied"));
  for (const entry of entries) {
    assert.equal(entry.keyId, keyId);
    assert.ok(entry.signature);
    assert.match(entry.inputDigest ?? "", /^[0-9a-f]{64}$/u);
    assert.equal(entry.workspacePath, home.workspace);
  }
  const verified = await store.verifyAuditLog({ [keyId]: publicKeyDer });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  assert.equal(verified.signed, verified.checked);
  assert.equal(verified.unverifiedSignatures, 0);
});

test("a remote session's entries carry its workspace identity and remote session id", { timeout: 60_000 }, async () => {
  const sessionId = String(
    await runTurn({
      decision: "allow",
      command: "echo remote",
      runtimeConfig: { workspaceIdentity: "ssh://build-host/srv/app" as WorkspaceId, remoteSessionId: "remote-session-7" },
    }),
  );
  const entries = (await store.listAuditEntries({ sessionId })).filter((entry) => entry.sessionId === sessionId);
  // A read-only command runs without a prompt: one execution entry.
  assert.deepEqual(entries.map((entry) => [entry.kind, entry.outcome]), [["execution", "completed"]]);
  for (const entry of entries) {
    assert.equal(entry.workspaceIdentity, "ssh://build-host/srv/app");
    assert.equal(entry.remoteSessionId, "remote-session-7");
  }
  assert.deepEqual(
    (await store.listAuditEntries({ workspaceIdentity: "ssh://build-host/srv/app" })).map((entry) => entry.sessionId),
    entries.map((entry) => entry.sessionId),
  );
});

test("an unknown key is counted, not trusted", async () => {
  const other = createPublicKey(generateKeyPairSync("ed25519").privateKey).export({ format: "der", type: "spki" });
  const result = await store.verifyAuditLog({ [auditKeyId(other)]: other });
  assert.equal(result.ok, true);
  assert.equal(result.unverifiedSignatures, result.signed);
});

function capture() {
  let text = "";
  return {
    stream: new Writable({
      write(chunk, _encoding, callback) {
        text += chunk.toString();
        callback();
      },
    }),
    text: () => text,
  };
}

test("after a rotation to a Secure Enclave key, `orvlet audit verify` takes the retired key first", async () => {
  // specs/audit-log-secure-enclave-v153.md: the Host signs with P-256 (a software P-256 key stands in).
  const hardware = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const hardwareDer = hardware.publicKey.export({ format: "der", type: "spki" });
  const before = (await store.listAuditEntries({ limit: 1 }))[0]?.seq ?? 0;
  setAuditSigningKeyProvider(async () => ({
    backend: "secure-enclave-p256",
    keyId: auditKeyId(hardwareDer),
    publicKeyDer: hardwareDer,
    retiredKeys: [{ keyId, publicKeyDer }],
    sign: async (hash) => sign("sha256", Buffer.from(hash), hardware.privateKey),
  }));
  try {
    await runTurn({ decision: "allow", command: "echo rotated > rotated.txt" });
    const rotated = (await store.listAuditEntries({ limit: 10 })).filter((entry) => entry.seq > before);
    assert.ok(rotated.length >= 2);
    assert.ok(rotated.every((entry) => entry.keyId === auditKeyId(hardwareDer)));
    const run = async (keys: Uint8Array[]) => {
      const out = capture();
      const code = await runAuditCommand({
        argv: ["verify", ...keys.flatMap((key) => ["--public-key", Buffer.from(key).toString("base64")])],
        stdout: out.stream,
        stderr: out.stream,
        env: home.env,
        cwd: home.workspace,
      });
      return { code, text: out.text() };
    };
    const both = await run([publicKeyDer, hardwareDer]);
    assert.equal(both.code, 0, both.text);
    assert.match(both.text, /all signed with the 2 given keys in order/u);
    const onlyOld = await run([publicKeyDer]);
    assert.equal(onlyOld.code, 2);
    assert.match(onlyOld.text, /signed by another key/u);
    const reversed = await run([hardwareDer, publicKeyDer]);
    assert.equal(reversed.code, 2);
    assert.match(reversed.text, /retired key/u);
  } finally {
    setAuditSigningKeyProvider(async () => ({ keyId, privateKeyDer }));
    const raw = new DatabaseSync(dbPath);
    try {
      raw.prepare("delete from audit_log where seq > ?").run(before);
    } finally {
      raw.close();
    }
  }
});

test("changing one entry makes verification fail, in the store and in `orvlet audit verify`", async () => {
  const base64Key = Buffer.from(publicKeyDer).toString("base64");
  const ok = capture();
  assert.equal(
    await runAuditCommand({ argv: ["verify", "--public-key", base64Key], stdout: ok.stream, stderr: capture().stream, env: home.env, cwd: home.workspace }),
    0,
    ok.text(),
  );
  assert.match(ok.text(), /The audit log verifies: \d+ entries, all signed with key [0-9a-f]{16}\./u);
  // Without the key the chain alone proves nothing: exit 3, never "verifies".
  const unchecked = capture();
  assert.equal(
    await runAuditCommand({ argv: ["verify"], stdout: unchecked.stream, stderr: capture().stream, env: home.env, cwd: home.workspace }),
    3,
  );
  assert.match(unchecked.text(), /signatures were not checked/u);

  // Tamper with the second entry: a denied approval is rewritten as allowed.
  const raw = new DatabaseSync(dbPath);
  try {
    raw.prepare("update audit_log set outcome = 'allowed' where seq = 2").run();
  } finally {
    raw.close();
  }
  const result = await store.verifyAuditLog({ [keyId]: publicKeyDer });
  assert.equal(result.ok, false);
  assert.equal(result.firstInvalidSeq, 2);
  assert.equal(result.problem, "The entry was changed after it was written.");

  const failed = capture();
  assert.equal(
    await runAuditCommand({ argv: ["verify", "--public-key", base64Key], stdout: failed.stream, stderr: capture().stream, env: home.env, cwd: home.workspace }),
    2,
  );
  assert.match(failed.text(), /does not verify at entry 2/u);

  // Re-hashing the changed entry does not help: its signature no longer matches.
  const { auditEntryHash } = await import("@orvlet/adapters/storage");
  const [second] = (await store.listAuditEntries({ limit: 1_000 })).filter((entry) => entry.seq === 2);
  const rehashed = auditEntryHash(second!.prevHash, second!);
  const raw2 = new DatabaseSync(dbPath);
  try {
    raw2.prepare("update audit_log set hash = ? where seq = 2").run(rehashed);
  } finally {
    raw2.close();
  }
  const resigned = await store.verifyAuditLog({ [keyId]: publicKeyDer });
  assert.equal(resigned.ok, false);
  assert.equal(resigned.firstInvalidSeq, 2);
  assert.equal(resigned.problem, "The signature does not match the entry.");
});
