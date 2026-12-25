// Row 1023: exercise Host-side receipt signing and offline CLI verification against a pinned key.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { auditEntryHash, auditKeyId, setAuditSigningKeyProvider } from "@orvlet/adapters/storage";
import { buildTaskBundle, taskBundleTranscriptDiffHash } from "@orvlet/shared/task-bundle";
import { signTaskBundleReceiptOp } from "../src/orvlet-protocol/audit-log.ts";
import type { OrvletProtocolAgentServerContext } from "../src/orvlet-protocol/server-types.ts";
import { runAuditCommand } from "../../cli/src/audit-command.ts";
import { verifyTaskBundleReceiptFile } from "../src/audit-log-cli.ts";

const GENESIS_HASH = "0".repeat(64);
const SESSION_ID = "session-receipt-test";

async function makeSignedBundle() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const privateKeyDer = new Uint8Array(privateKey.export({ format: "der", type: "pkcs8" }));
  const publicKeyDer = new Uint8Array(publicKey.export({ format: "der", type: "spki" }));
  const keyId = auditKeyId(publicKeyDer);
  setAuditSigningKeyProvider(async () => ({ keyId, privateKeyDer }));

  const auditEntryBase = {
    seq: 1,
    time: 1_790_769_600_000,
    sessionId: SESSION_ID,
    kind: "execution" as const,
    toolName: "Edit",
    toolCallId: "edit-1",
    outcome: "completed" as const,
    inputDigest: "a".repeat(64),
    keyId,
  };
  const hash = auditEntryHash(GENESIS_HASH, auditEntryBase);
  const auditEntry = {
    ...auditEntryBase,
    prevHash: GENESIS_HASH,
    hash,
    signature: sign(null, Buffer.from(hash, "hex"), privateKey).toString("base64"),
  };
  const fakeStore = {
    getSession: async () => ({ directory: "/project" }),
    messages: async () => [{ info: { id: "message-1" }, parts: [{ text: "saved transcript" }] }],
    auditPublicKeys: async () => ({ [keyId]: publicKeyDer }),
    listAuditEntries: async ({ sessionId }: { sessionId?: string }) =>
      sessionId === SESSION_ID ? [auditEntry] : [],
    verifyAuditLog: async () => ({
      ok: true,
      checked: 1,
      signed: 1,
      unsigned: 0,
      unverifiedSignatures: 0,
    }),
  };
  const context = {
    sessions: new Map([[SESSION_ID, { workspace: { workspacePath: "/project", workspaceKey: "/project" } }]]),
    requestClient: async () => ({ ok: true, keyId, privateKey: Buffer.from(privateKeyDer).toString("base64") }),
    v4Gateway: {
      rebuildConversationProjection: async () => {},
      rowsRange: async () => ({ atLogEpoch: "epoch-1", atSeq: 2, atRevision: 2, hasMore: false,
        rows: [
          { kind: "userInput", rowId: 1, turnId: "turn-1", origin: "realUser", text: "Review this change" },
          { kind: "assistantText", rowId: 2, turnId: "turn-1", text: "Reviewed." },
        ],
      }),
    },
    deps: { sessionStore: fakeStore },
  } as unknown as OrvletProtocolAgentServerContext;
  const bundle = buildTaskBundle({
    title: "Receipt test",
    exportedAt: new Date("2026-09-30T12:00:00.000Z"),
    entries: [
      { kind: "user", text: "Review this change" },
      { kind: "assistant", text: "Reviewed." },
    ],
  });
  const transcriptDiffHash = await taskBundleTranscriptDiffHash(bundle);
  const receipt = await signTaskBundleReceiptOp(context, {
    workspace: { workspacePath: "/project", workspaceKey: "/project" },
    sessionId: SESSION_ID,
    transcriptDiffHash,
  });
  return { bundle: { ...bundle, receipt }, keyId, publicKeyDer, context, transcriptDiffHash };
}

function capture() {
  let value = "";
  return {
    stream: new Writable({
      write(chunk, _encoding, callback) {
        value += chunk.toString();
        callback();
      },
    }),
    text: () => value,
  };
}

test("first-party export validates its supplied digest against authoritative rows and the CLI checks bundle bytes against it", async () => {
  const sample = await makeSignedBundle();
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row-1023-"));
  const path = join(dir, "receipt.orvlet-task.json");
  try {
    await writeFile(path, JSON.stringify(sample.bundle), "utf8");
    const result = await verifyTaskBundleReceiptFile({
      bundlePath: path,
      publicKeyDer: sample.publicKeyDer,
    });
    assert.equal(result.ok, true, result.problem);
    assert.equal(result.keyId, sample.keyId);
    assert.equal(result.excerptEntries, 1);
    assert.deepEqual(Object.keys(sample.bundle.receipt.auditExcerpt[0]!).sort(), [
      "hash",
      "keyId",
      "seq",
      "signature",
    ]);
    assert.equal(JSON.stringify(sample.bundle).includes(SESSION_ID), false);

    const stdout = capture();
    const stderr = capture();
    const exitCode = await runAuditCommand({
      argv: [
        "verify",
        "--bundle",
        path,
        "--public-key",
        Buffer.from(sample.publicKeyDer).toString("base64"),
      ],
      stdout: stdout.stream,
      stderr: stderr.stream,
      env: {},
      cwd: dir,
    });
    assert.equal(exitCode, 0, stderr.text() || stdout.text());
    assert.match(stdout.text(), /task bundle verifies/u);
  } finally {
    setAuditSigningKeyProvider(undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

test("task receipt verification rejects changed transcript content and a different pinned key", async () => {
  const sample = await makeSignedBundle();
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row-1023-"));
  const path = join(dir, "receipt.orvlet-task.json");
  try {
    const changed = { ...sample.bundle, entries: [{ kind: "user", text: "Changed" }] };
    await writeFile(path, JSON.stringify(changed), "utf8");
    const mismatch = await verifyTaskBundleReceiptFile({
      bundlePath: path,
      publicKeyDer: sample.publicKeyDer,
    });
    assert.equal(mismatch.ok, false);
    assert.match(mismatch.problem ?? "", /transcript|diff|digest/u);

    await writeFile(path, JSON.stringify(sample.bundle), "utf8");
    const otherKey = generateKeyPairSync("ed25519").publicKey.export({
      format: "der",
      type: "spki",
    });
    const wrongPin = await verifyTaskBundleReceiptFile({
      bundlePath: path,
      publicKeyDer: otherKey,
    });
    assert.equal(wrongPin.ok, false);
    assert.match(wrongPin.problem ?? "", /key|signature/u);
  } finally {
    setAuditSigningKeyProvider(undefined);
    await rm(dir, { recursive: true, force: true });
  }
});

test("task receipt signing rejects a caller session that is not active in its owning workspace", async () => {
  const sample = await makeSignedBundle();
  try {
    await assert.rejects(
      signTaskBundleReceiptOp(sample.context, {
        workspace: { workspacePath: "/project", workspaceKey: "/project" },
        sessionId: `${SESSION_ID}-other`,
        transcriptDiffHash: sample.transcriptDiffHash,
      }),
      /must be active and settled in this workspace/u,
    );
  } finally {
    setAuditSigningKeyProvider(undefined);
  }
});
