import { z } from "zod";
// Audit log methods of the agent (specs/audit-log.md): `audit/list` and `audit/verify` over this
// machine's session store, and the signing key the owning Host hands over on request.
import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, verify } from "node:crypto";
import { auditKeyId, verifyAuditEntrySignature } from "@orvlet/adapters/storage";
import { buildTaskBundle, collectTaskBundleEntries, taskBundleTranscriptDiffHash, taskBundleReceiptParamsSchema, taskBundleReceiptPayload, taskBundleReceiptSchema, TASK_BUNDLE_RECEIPT_MAX_AUDIT_ENTRIES, type TaskBundleReceipt } from "@orvlet/shared/task-bundle";
import { PROTOCOL_V4_LIMITS, type ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import type { AuditHead, AuditLogPort, AuditSigningInfo, AuditSigningKey } from "@orvlet/contracts";
import { orvletProtocolMethods } from "@orvlet/shared";
import {
  auditHeadRecordResponseSchema,
  auditListParamsSchema,
  auditSigningKeyResponseSchema,
  auditSignHashResponseSchema,
  auditVerifyParamsSchema,
  type AuditListResult,
  type AuditVerifyResultWire,
} from "@orvlet/shared/audit-log";
import { pastedSecretResponseSchema, secretRequestStoreResponseSchema, type SecretRequestStore } from "@orvlet/shared/pasted-secrets";
import { brokerCredentialResponseSchema } from "@orvlet/shared/credential-broker";
import { ProtocolRequestError, parseParams, type OrvletProtocolAgentServerContext } from "./server-types.js";

const AUDIT_KEY_TIMEOUT_MS = 20_000;
/** The Host's helper gives up after 10 seconds; leave room for the pipe. */
const AUDIT_SIGN_TIMEOUT_MS = 15_000;

type AuditStore = AuditLogPort & {
  auditPublicKeys(): Promise<Record<string, Uint8Array>>;
  auditSigningInfo(): Promise<AuditSigningInfo>;
};

function requireAuditStore(context: OrvletProtocolAgentServerContext): AuditStore {
  const store = context.deps.sessionStore as Partial<AuditStore> | undefined;
  if (!store?.listAuditEntries || !store.verifyAuditLog || !store.auditPublicKeys) {
    throw new ProtocolRequestError(-32003, "The audit log needs the agent's session store");
  }
  if (store.auditSigningInfo) return store as AuditStore;
  // A store without signing details (older or test stores): its one public key is the active key.
  const publicKeys = store.auditPublicKeys.bind(store);
  return Object.assign(Object.create(store) as AuditStore, {
    auditSigningInfo: async (): Promise<AuditSigningInfo> => {
      const [keyId, publicKeyDer] = Object.entries(await publicKeys())[0] ?? [];
      return { retiredKeys: [], ...(keyId && publicKeyDer ? { key: { keyId, publicKeyDer } } : {}) };
    },
  });
}

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

/** The active key, retired keys, backend and notice (never silent about a fallback or a failure). */
function signingKeyFields(info: AuditSigningInfo): Pick<
  AuditListResult,
  "keyId" | "publicKey" | "signingBackend" | "signingNotice" | "retiredKeys"
> {
  return {
    ...(info.key ? { keyId: info.key.keyId, publicKey: base64(info.key.publicKeyDer) } : {}),
    ...(info.backend ? { signingBackend: info.backend } : {}),
    ...(info.notice ? { signingNotice: info.notice.slice(0, 500) } : {}),
    ...(info.retiredKeys.length
      ? { retiredKeys: info.retiredKeys.map((key) => ({ keyId: key.keyId, publicKey: base64(key.publicKeyDer) })) }
      : {}),
  };
}

export async function listAuditLogOp(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<AuditListResult> {
  const params = parseParams(auditListParamsSchema, rawParams);
  const store = requireAuditStore(context);
  const entries = await store.listAuditEntries({
    ...(params.limit ? { limit: params.limit } : {}),
    ...(params.beforeSeq ? { beforeSeq: params.beforeSeq } : {}),
    ...(params.toolName ? { toolName: params.toolName } : {}),
    ...(params.kind ? { kind: params.kind } : {}),
    ...(params.outcome ? { outcome: params.outcome } : {}),
    ...(params.since !== undefined ? { since: params.since } : {}),
  });
  return { entries, ...signingKeyFields(await store.auditSigningInfo()) };
}

/** Verifies the whole chain with the public key of the Host's signing key (the trust anchor). */
export async function verifyAuditLogOp(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<AuditVerifyResultWire> {
  const params = parseParams(auditVerifyParamsSchema, rawParams);
  const store = requireAuditStore(context);
  const info = await store.auditSigningInfo();
  const keys = [...info.retiredKeys, ...(info.key ? [info.key] : [])];
  const publicKeys = Object.fromEntries(keys.map((key) => [key.keyId, key.publicKeyDer]));
  // With the Host's keys every entry must carry a signature by one of them, oldest key first (strict).
  const result = await store.verifyAuditLog(publicKeys, {
    strict: keys.length > 0,
    keyOrder: keys.map((key) => key.keyId),
    ...(params.anchorSeq ? { anchorSeq: params.anchorSeq } : {}),
  });
  return { ...result, ...signingKeyFields(info) };
}

export function createProtocolAuditSigningKeyProvider(
  context: Pick<OrvletProtocolAgentServerContext, "requestClient">,
): () => Promise<AuditSigningKey | undefined> {
  return async () => {
    try {
      const result = await context.requestClient(
        orvletProtocolMethods.interactionRequestAuditSigningKey,
        { requestId: `audit-key:${randomUUID()}` },
        auditSigningKeyResponseSchema,
        { timeoutMs: AUDIT_KEY_TIMEOUT_MS },
      );
      if (!result.ok) return undefined;
      const retiredKeys = (result.retiredKeys ?? []).map((key) => ({
        keyId: key.keyId,
        publicKeyDer: Buffer.from(key.publicKey, "base64"),
      }));
      if ("privateKey" in result) {
        return {
          backend: "software-ed25519",
          keyId: result.keyId,
          privateKeyDer: Buffer.from(result.privateKey, "base64"),
          ...(result.notice ? { notice: result.notice } : {}),
          retiredKeys,
        };
      }
      // Secure Enclave key (specs/audit-log-secure-enclave-v153.md): the Host signs each hash.
      const keyId = result.keyId;
      return {
        backend: "secure-enclave-p256",
        keyId,
        publicKeyDer: Buffer.from(result.publicKey, "base64"),
        retiredKeys,
        ...(result.notice ? { notice: result.notice } : {}),
        sign: async (hash) => {
          const signed = await context.requestClient(
            orvletProtocolMethods.interactionSignAuditHash,
            { requestId: `audit-sign:${randomUUID()}`, keyId, hash: Buffer.from(hash).toString("hex") },
            auditSignHashResponseSchema,
            { timeoutMs: AUDIT_SIGN_TIMEOUT_MS },
          );
          if (!signed.ok) throw new Error(signed.errorMessage);
          return Buffer.from(signed.signature, "base64");
        },
      };
    } catch {
      // An older Host or a closed pipe: entries stay chained but unsigned.
      return undefined;
    }
  };
}

/**
 * After each signed append the new head goes to the owning Host, which keeps the newest one outside
 * the database as the log's trust anchor. Best effort: an older Host or a closed pipe is ignored.
 */
export function createProtocolAuditHeadRecorder(
  context: Pick<OrvletProtocolAgentServerContext, "requestClient">,
): (head: AuditHead) => void {
  return (head) => {
    void context
      .requestClient(
        orvletProtocolMethods.interactionRecordAuditHead,
        { requestId: `audit-head:${randomUUID()}`, head },
        auditHeadRecordResponseSchema,
        { timeoutMs: AUDIT_KEY_TIMEOUT_MS },
      )
      .catch(() => undefined);
  };
}

/** Brokered secrets come from the owning Host's credential store (specs/credential-broker.md). */
export function createProtocolBrokerSecretProvider(
  context: Pick<OrvletProtocolAgentServerContext, "requestClient">,
): (name: string) => Promise<string | undefined> {
  return async (name) => {
    try {
      const result = await context.requestClient(
        orvletProtocolMethods.interactionRequestBrokerCredential,
        { requestId: `broker:${randomUUID()}`, name },
        brokerCredentialResponseSchema,
        { timeoutMs: AUDIT_KEY_TIMEOUT_MS },
      );
      return result.ok ? result.secret : undefined;
    } catch {
      return undefined;
    }
  };
}

/** Pasted secrets (specs/pasted-secret-vault.md) come from the owning Host's credential store by id. */
export function createProtocolPastedSecretResolver(
  context: Pick<OrvletProtocolAgentServerContext, "requestClient">,
): (id: string, projectKey?: string) => Promise<string | undefined> {
  return async (id, projectKey) => {
    try {
      const result = await context.requestClient(
        orvletProtocolMethods.interactionRequestPastedSecret,
        { requestId: `pasted:${randomUUID()}`, id, ...(projectKey ? { projectKey } : {}) },
        pastedSecretResponseSchema,
        { timeoutMs: AUDIT_KEY_TIMEOUT_MS },
      );
      return result.ok ? result.secret : undefined;
    } catch {
      return undefined;
    }
  };
}

/** Agent-requested secrets (row 3127): the owning Host stores the answer and returns a reference, a path or a note. */
export function createProtocolSecretRequestStore(
  context: Pick<OrvletProtocolAgentServerContext, "requestClient">,
): SecretRequestStore {
  return {
    store: (params) =>
      context.requestClient(
        orvletProtocolMethods.interactionStoreRequestedSecret,
        params,
        secretRequestStoreResponseSchema,
        { timeoutMs: AUDIT_KEY_TIMEOUT_MS },
      ),
    consumeFile: async (path) => {
      await context
        .requestClient(
          orvletProtocolMethods.interactionConsumeRequestedSecretFile,
          { requestId: `secret-file:${randomUUID()}`, path },
          secretRequestStoreResponseSchema.or(z.object({ ok: z.literal(true) }).passthrough()),
          { timeoutMs: AUDIT_KEY_TIMEOUT_MS },
        )
        .catch(() => undefined);
    },
  };
}

/** Sign only a matching export of this workspace's settled, persisted conversation. */
export async function signTaskBundleReceiptOp(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<TaskBundleReceipt> {
  const params = parseParams(taskBundleReceiptParamsSchema, rawParams);
  const record = context.sessions.get(params.sessionId);
  const identity = (workspace: typeof params.workspace) => workspace.workspaceIdentity?.trim() || workspace.workspacePath;
  const current = () => record && context.sessions.get(params.sessionId) === record &&
    identity(record.workspace) === identity(params.workspace) &&
    record.workspace.workspacePath === params.workspace.workspacePath &&
    record.workspace.remoteSessionId === params.workspace.remoteSessionId &&
    !record.activeAbortController && !record.app?.runtime?.getActiveTurnInfo?.() &&
    !record.app?.runtime?.getActiveForegroundExecutionId?.() && !record.temporary && record.historyPersistence !== "none";
  if (!current()) throw new ProtocolRequestError(-32003, "The saved task must be active and settled in this workspace");
  const store = requireAuditStore(context);
  const sessionStore = context.deps.sessionStore;
  const gateway = context.v4Gateway;
  if (!sessionStore || !gateway) throw new ProtocolRequestError(-32003, "The task receipt needs persisted transcript materialization");
  const persisted = await sessionStore.getSession(params.sessionId as never);
  if (!persisted || persisted.directory !== record!.workspace.workspacePath ||
    (persisted.workspaceID ? String(persisted.workspaceID) : undefined) !== record!.workspace.workspaceIdentity?.trim()) {
    throw new ProtocolRequestError(-32003, "The saved task transcript is unavailable in this workspace");
  }
  const persistedDigest = async () => {
    const target = await sessionStore.getSession(params.sessionId as never);
    if (!target || target.directory !== record!.workspace.workspacePath ||
      (target.workspaceID ? String(target.workspaceID) : undefined) !== record!.workspace.workspaceIdentity?.trim()) {
      throw new ProtocolRequestError(-32003, "The saved task owner changed before signing");
    }
    const messages = await sessionStore.messages({ sessionID: params.sessionId as never });
    const text = JSON.stringify(messages);
    if (!messages.length || Buffer.byteLength(text) > 20 * 1024 * 1024) {
      throw new ProtocolRequestError(-32003, "The saved transcript is unavailable or too large for a receipt");
    }
    return createHash("sha256").update(text).digest("hex");
  };
  const storedHash = await persistedDigest();
  // Reuse the gateway's stored message/part hydration instead of trusting a renderer or memory log.
  await gateway.rebuildConversationProjection(params.sessionId);
  const page = await gateway.rowsRange({ sessionId: params.sessionId,
    limit: PROTOCOL_V4_LIMITS.rowsRangeMaxLimit, clientMode: "desktop-continuous" });
  const stamp = (value: typeof page) => JSON.stringify([value.atLogEpoch, value.atSeq, value.atRevision]);
  const expectedStamp = stamp(page);
  let cursor = page;
  let rows: ConversationRow[] = [...page.rows];
  while (cursor.hasMore) {
    const beforeRowId = cursor.rows[0]?.rowId;
    if (beforeRowId === undefined || rows.length >= 5_000) {
      throw new ProtocolRequestError(-32003, "The full task transcript cannot fit in a signed bundle");
    }
    cursor = await gateway.rowsRange({ sessionId: params.sessionId, beforeRowId,
      limit: PROTOCOL_V4_LIMITS.rowsRangeMaxLimit, clientMode: "desktop-continuous" });
    if (stamp(cursor) !== expectedStamp || !cursor.rows.length || cursor.rows.some((row) => row.rowId >= beforeRowId)) {
      throw new ProtocolRequestError(-32003, "The task transcript changed while preparing its receipt");
    }
    rows = [...cursor.rows, ...rows];
  }
  if (rows.length > 5_000) throw new ProtocolRequestError(-32003, "The full task transcript cannot fit in a signed bundle");
  const drafts = collectTaskBundleEntries(rows);
  if (drafts.some((entry) => "text" in entry && entry.text.length > 200_000)) {
    throw new ProtocolRequestError(-32003, "The full task transcript cannot fit in a signed bundle");
  }
  const bundle = buildTaskBundle({ title: "", exportedAt: new Date(0),
    workspaceRoot: record!.workspace.workspacePath, entries: drafts });
  if (new Set(bundle.entries.flatMap((entry) => entry.kind === "tool" && entry.file ? [entry.file.path] : [])).size > 2_000) {
    throw new ProtocolRequestError(-32003, "The full task diff cannot fit in a signed bundle");
  }
  if (!bundle.entries.length || await taskBundleTranscriptDiffHash(bundle) !== params.transcriptDiffHash) {
    throw new ProtocolRequestError(-32003, "The bundle transcript and diff do not match the saved task; refresh the export preview");
  }
  if (!current()) throw new ProtocolRequestError(-32003, "The task owner changed while preparing its receipt");
  const publicKeys = await store.auditPublicKeys();
  const chain = await store.verifyAuditLog(publicKeys);
  if (!chain.ok || chain.unverifiedSignatures) throw new ProtocolRequestError(-32003, "The stored audit log does not verify");
  const excerpt = (await store.listAuditEntries({ sessionId: params.sessionId,
    limit: TASK_BUNDLE_RECEIPT_MAX_AUDIT_ENTRIES })).sort((a, b) => a.seq - b.seq);
  const key = await createProtocolAuditSigningKeyProvider(context)();
  if (!key) throw new ProtocolRequestError(-32003, "The owning Host audit signer is unavailable");
  const hardware = key.backend === "secure-enclave-p256";
  const privateKey = hardware ? undefined : createPrivateKey({ key: Buffer.from(key.privateKeyDer), format: "der", type: "pkcs8" });
  const publicKey = privateKey
    ? createPublicKey(privateKey)
    : createPublicKey({ key: Buffer.from((key as { publicKeyDer: Uint8Array }).publicKeyDer), format: "der", type: "spki" });
  const publicDer = publicKey.export({ format: "der", type: "spki" });
  const keyTypeOk = hardware
    ? publicKey.asymmetricKeyType === "ec" && publicKey.asymmetricKeyDetails?.namedCurve === "prime256v1"
    : privateKey?.asymmetricKeyType === "ed25519";
  if (!keyTypeOk || auditKeyId(publicDer) !== key.keyId ||
    !publicKeys[key.keyId] || !Buffer.from(publicKeys[key.keyId]!).equals(publicDer) || !excerpt.length ||
    excerpt.some((entry) => entry.sessionId !== params.sessionId || entry.keyId !== key.keyId || !entry.signature ||
      !verifyAuditEntrySignature(publicKey, entry.hash, entry.signature))) {
    throw new ProtocolRequestError(-32003, "The session audit excerpt does not match the owning Host signing key");
  }
  const fence = async () => {
    const finalStoredHash = await persistedDigest();
    const finalPage = await gateway.rowsRange({ sessionId: params.sessionId, limit: 1, clientMode: "desktop-continuous" });
    if (!current() || stamp(finalPage) !== expectedStamp || finalStoredHash !== storedHash) {
      throw new ProtocolRequestError(-32003, "The task transcript or owner changed before signing; refresh the export preview");
    }
  };
  await fence();
  const unsigned = {
    version: 1 as const, algorithm: hardware ? "ecdsa-p256-sha256" as const : "ed25519" as const, keyId: key.keyId,
    sessionHash: createHash("sha256").update(params.sessionId).digest("hex"),
    transcriptDiffHash: params.transcriptDiffHash,
    auditExcerpt: excerpt.map((entry) => ({ seq: entry.seq, hash: entry.hash, keyId: entry.keyId!, signature: entry.signature! })),
  };
  const payload = taskBundleReceiptPayload(unsigned);
  if (!hardware) {
    return taskBundleReceiptSchema.parse({ ...unsigned, signature: sign(null, payload, privateKey!).toString("base64") });
  }
  // The Host signs 32-byte digests only: ECDSA P-256 over SHA-256 of SHA-256 of the payload. The
  // signature arrives asynchronously, so the fence is checked again before it is returned.
  const digest = createHash("sha256").update(payload).digest();
  let signature: Uint8Array;
  try {
    signature = await key.sign(digest);
  } catch (error) {
    throw new ProtocolRequestError(-32003, `The owning Host audit signer is unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!verify("sha256", digest, publicKey, signature)) {
    throw new ProtocolRequestError(-32003, "The owning Host receipt signature does not match its key");
  }
  await fence();
  return taskBundleReceiptSchema.parse({ ...unsigned, signature: Buffer.from(signature).toString("base64") });
}
