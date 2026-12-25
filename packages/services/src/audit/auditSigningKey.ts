// The key that signs this machine's audit log (specs/audit-log.md,
// specs/audit-log-secure-enclave-v153.md). The Host owns it in Orvlet's credential store (sealed with
// the Keychain-held Safe Storage key on macOS, under the protected `storage:` namespace).
//
// - Secure Enclave P-256 (preferred): a non-exportable key made by the bundled helper. The Host keeps
//   its public key and opaque key blob, signs every entry hash itself and gives its agents only the
//   public key.
// - Software Ed25519 (fallback, reported with a notice): created on first use when the Secure Enclave
//   cannot be used, and handed only to this Host's own agents over their private stdio pipe.
//
// Once a Secure Enclave key exists the Host never falls back to software: signing fails instead.
// Key creation is serialized across every Host that shares the credential store (one per window),
// so they all use the stored key. A damaged hardware record is kept, its public key stays trusted,
// and the replacement is reported.
import { createHash, createPrivateKey, createPublicKey, generateKeyPair, verify, type KeyObject } from "node:crypto";
import { promisify } from "node:util";
import { withFileLock } from "@orvlet/shared/node";
import {
  AUDIT_ANCHOR_CREDENTIAL,
  AUDIT_SIGNING_HARDWARE_KEY_CREDENTIAL,
  AUDIT_SIGNING_KEY_CREDENTIAL,
} from "@orvlet/shared/audit-log";
import type { ICredentialService } from "../credential/credential.js";
import { createServiceLogger } from "../logger/serviceLogger.js";
import {
  SecureEnclaveHelperUnavailableError,
  SecureEnclaveUnavailableError,
  type SecureEnclaveAuditSigner,
} from "./secureEnclaveAuditSigner.js";

const generateKeyPairAsync = promisify(generateKeyPair);
const MAX_RETIRED_KEYS = 16;
/** Longer than a Secure Enclave key creation (the helper times out after 10 s). */
const KEY_CREATION_LOCK_MAX_WAIT_MS = 30_000;
/** A damaged hardware record is kept under this prefix plus a hash of its content. */
const DAMAGED_HARDWARE_RECORD_PREFIX = `${AUDIT_SIGNING_HARDWARE_KEY_CREDENTIAL}:damaged:`;
const logger = createServiceLogger("auditSigningKey");

export interface AuditRetiredKeyMaterial {
  keyId: string;
  /** SPKI DER. */
  publicKeyDer: Uint8Array;
}

export interface SoftwareAuditSigningKeyMaterial {
  backend: "software-ed25519";
  keyId: string;
  /** PKCS#8 DER. */
  privateKeyDer: Uint8Array;
  /** SPKI DER. */
  publicKeyDer: Uint8Array;
  retired: AuditRetiredKeyMaterial[];
  /** Why this host does not sign with the Secure Enclave. */
  notice?: string;
}

export interface SecureEnclaveAuditSigningKeyMaterial {
  backend: "secure-enclave-p256";
  keyId: string;
  /** SPKI DER of the P-256 public key. */
  publicKeyDer: Uint8Array;
  /** Earlier keys of this host, oldest first. */
  retired: AuditRetiredKeyMaterial[];
  /** Set when this Host replaced a damaged hardware key record (until the Host restarts). */
  notice?: string;
}

export type AuditSigningKeyMaterial = SoftwareAuditSigningKeyMaterial | SecureEnclaveAuditSigningKeyMaterial;

export function auditKeyIdOf(publicKeyDer: Uint8Array): string {
  return createHash("sha256").update(publicKeyDer).digest("hex").slice(0, 16);
}

/** Verifies an entry signature with an Ed25519 or P-256 public key (SPKI DER). */
export function verifyAuditSignature(publicKeyDer: Uint8Array, hashHex: string, signatureBase64: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKeyDer), format: "der", type: "spki" });
    const algorithm = key.asymmetricKeyType === "ed25519" ? null : key.asymmetricKeyType === "ec" ? "sha256" : undefined;
    if (algorithm === undefined) return false;
    return verify(algorithm, Buffer.from(hashHex, "hex"), key, Buffer.from(signatureBase64, "base64"));
  } catch {
    return false;
  }
}

function parseSoftware(stored: string | null): Omit<SoftwareAuditSigningKeyMaterial, "retired" | "notice"> | undefined {
  if (!stored) return undefined;
  try {
    const value = JSON.parse(stored) as { keyId?: unknown; privateKey?: unknown };
    if (typeof value.keyId !== "string" || typeof value.privateKey !== "string") return undefined;
    const privateKeyDer = Buffer.from(value.privateKey, "base64");
    const privateKey = createPrivateKey({ key: privateKeyDer, format: "der", type: "pkcs8" });
    if (privateKey.asymmetricKeyType !== "ed25519") return undefined;
    const publicKeyDer = createPublicKey(privateKey).export({ format: "der", type: "spki" });
    return auditKeyIdOf(publicKeyDer) === value.keyId
      ? { backend: "software-ed25519", keyId: value.keyId, privateKeyDer, publicKeyDer }
      : undefined;
  } catch {
    return undefined;
  }
}

function isP256(publicKeyDer: Uint8Array): boolean {
  try {
    const key: KeyObject = createPublicKey({ key: Buffer.from(publicKeyDer), format: "der", type: "spki" });
    return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1";
  } catch {
    return false;
  }
}

function parseRetired(value: unknown): AuditRetiredKeyMaterial[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_RETIRED_KEYS) return undefined;
  const retired: AuditRetiredKeyMaterial[] = [];
  for (const item of value as Array<{ keyId?: unknown; publicKey?: unknown }>) {
    if (typeof item?.keyId !== "string" || typeof item.publicKey !== "string") return undefined;
    const publicKeyDer = Buffer.from(item.publicKey, "base64");
    if (auditKeyIdOf(publicKeyDer) !== item.keyId) return undefined;
    retired.push({ keyId: item.keyId, publicKeyDer });
  }
  return retired;
}

interface HardwareRecord {
  keyId: string;
  publicKeyDer: Uint8Array;
  keyBlob: Uint8Array;
  retired: AuditRetiredKeyMaterial[];
}

type HardwareRead =
  | { kind: "absent" }
  | { kind: "ok"; record: HardwareRecord }
  /** Present but unusable; `salvaged` holds the public keys that could still be read, oldest first. */
  | { kind: "damaged"; raw: string; salvaged: AuditRetiredKeyMaterial[] };

function readHardware(stored: string | null): HardwareRead {
  if (stored === null) return { kind: "absent" };
  const record = parseHardware(stored);
  return record ? { kind: "ok", record } : { kind: "damaged", raw: stored, salvaged: salvageHardware(stored) };
}

/** The public keys of a damaged record that still check out (its retired keys, then its own key). */
function salvageHardware(stored: string): AuditRetiredKeyMaterial[] {
  let value: { keyId?: unknown; publicKey?: unknown; retired?: unknown };
  try {
    value = JSON.parse(stored) as typeof value;
  } catch {
    return [];
  }
  if (typeof value !== "object" || value === null) return [];
  const salvaged: AuditRetiredKeyMaterial[] = [];
  if (Array.isArray(value.retired)) {
    for (const item of value.retired.slice(-MAX_RETIRED_KEYS)) salvaged.push(...(parseRetired([item]) ?? []));
  }
  if (typeof value.keyId === "string" && typeof value.publicKey === "string") {
    const publicKeyDer = Buffer.from(value.publicKey, "base64");
    if (isP256(publicKeyDer) && auditKeyIdOf(publicKeyDer) === value.keyId) salvaged.push({ keyId: value.keyId, publicKeyDer });
  }
  return salvaged;
}

/** Oldest first, without duplicates, at most MAX_RETIRED_KEYS (the oldest are dropped). */
function mergeRetired(...lists: AuditRetiredKeyMaterial[][]): AuditRetiredKeyMaterial[] {
  const merged: AuditRetiredKeyMaterial[] = [];
  for (const key of lists.flat()) if (!merged.some((known) => known.keyId === key.keyId)) merged.push(key);
  return merged.slice(-MAX_RETIRED_KEYS);
}

function damagedNotice(damaged: { salvaged: AuditRetiredKeyMaterial[] }, replaced: boolean): string {
  const old = damaged.salvaged.at(-1);
  const kept = replaced
    ? "a copy of the damaged record is kept in the credential store."
    : "the damaged record is left in place.";
  return old
    ? `The stored Secure Enclave key record was damaged. Its public key (${old.keyId}) is kept, so entries it signed still verify; ${kept}`
    : `The stored Secure Enclave key record was damaged and could not be read, so entries signed by the earlier key no longer verify on this host; ${kept}`;
}

function parseHardware(stored: string | null): HardwareRecord | undefined {
  if (!stored) return undefined;
  try {
    const value = JSON.parse(stored) as {
      version?: unknown;
      backend?: unknown;
      keyId?: unknown;
      publicKey?: unknown;
      keyBlob?: unknown;
      retired?: unknown;
    };
    if (value.version !== 1 || value.backend !== "secure-enclave-p256") return undefined;
    if (typeof value.keyId !== "string" || typeof value.publicKey !== "string" || typeof value.keyBlob !== "string") {
      return undefined;
    }
    const publicKeyDer = Buffer.from(value.publicKey, "base64");
    const keyBlob = Buffer.from(value.keyBlob, "base64");
    const retired = parseRetired(value.retired ?? []);
    if (!retired || keyBlob.length === 0 || !isP256(publicKeyDer) || auditKeyIdOf(publicKeyDer) !== value.keyId) {
      return undefined;
    }
    return { keyId: value.keyId, publicKeyDer, keyBlob, retired };
  } catch {
    return undefined;
  }
}

function serializeHardware(record: HardwareRecord): string {
  return JSON.stringify({
    version: 1,
    backend: "secure-enclave-p256",
    keyId: record.keyId,
    publicKey: Buffer.from(record.publicKeyDer).toString("base64"),
    keyBlob: Buffer.from(record.keyBlob).toString("base64"),
    retired: record.retired.map((key) => ({ keyId: key.keyId, publicKey: Buffer.from(key.publicKeyDer).toString("base64") })),
  });
}

function unavailableReason(error: unknown): string {
  if (error instanceof SecureEnclaveHelperUnavailableError) return error.message;
  if (error instanceof SecureEnclaveUnavailableError) return error.message;
  return error instanceof Error ? error.message.slice(0, 300) : "The Secure Enclave audit helper failed.";
}

/** Runs `operation` while no other Host sharing the credential store creates or rotates a key. */
export type AuditKeyCreationLock = <T>(operation: () => Promise<T>) => Promise<T>;

/**
 * The cross-process key-creation lock for the Hosts sharing `credentialsFile` (one per window). It
 * is a separate lock file next to the store, so the store's own lock is free for the saves inside.
 */
export function auditSigningKeyFileLock(credentialsFile: string): AuditKeyCreationLock {
  return (operation) =>
    withFileLock(`${credentialsFile}.audit-signing-key`, operation, { lockMaxWaitMs: KEY_CREATION_LOCK_MAX_WAIT_MS });
}

/** Without a file lock: one queue per credential store object (Hosts in one process). */
const inProcessLocks = new WeakMap<object, Promise<unknown>>();
function inProcessLock(credentials: object): AuditKeyCreationLock {
  return (operation) => {
    const previous = inProcessLocks.get(credentials) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(operation);
    inProcessLocks.set(credentials, next.catch(() => undefined));
    return next;
  };
}

export interface AuditSigningKeyStoreOptions {
  /** The Secure Enclave signer; absent when the helper is not in this installation. */
  secureEnclave?: SecureEnclaveAuditSigner;
  /** Why `secureEnclave` is absent (shown to the user with the software fallback). */
  secureEnclaveMissingReason?: string;
  /**
   * Serializes key creation with the other Hosts that share the credential store
   * (`auditSigningKeyFileLock`). Defaults to a lock shared by the stores of one credential object.
   */
  exclusive?: AuditKeyCreationLock;
}

export interface AuditSigningKeyStore {
  /** The active key (created or rotated on first use). Hardware keys come without their blob. */
  get(): Promise<AuditSigningKeyMaterial>;
  /** Signs one 32-byte entry hash with the active Secure Enclave key. Refuses any other key. */
  sign(keyId: string, hash: Uint8Array): Promise<Uint8Array>;
}

export function createAuditSigningKeyStore(
  credentials: Pick<ICredentialService, "load" | "save" | "delete">,
  options: AuditSigningKeyStoreOptions = {},
): AuditSigningKeyStore {
  let pending: Promise<AuditSigningKeyMaterial> | undefined;
  let keyBlob: Uint8Array | undefined;
  const exclusive = options.exclusive ?? inProcessLock(credentials);

  async function loadOrCreateSoftware(
    notice: string,
    retired: AuditRetiredKeyMaterial[] = [],
  ): Promise<SoftwareAuditSigningKeyMaterial> {
    const existing = parseSoftware(await credentials.load(AUDIT_SIGNING_KEY_CREDENTIAL));
    if (existing) return { ...existing, retired, notice };
    const { privateKey } = (await generateKeyPairAsync("ed25519")) as { privateKey: KeyObject };
    const privateKeyDer = privateKey.export({ format: "der", type: "pkcs8" });
    const publicKeyDer = createPublicKey(privateKey).export({ format: "der", type: "spki" });
    const keyId = auditKeyIdOf(publicKeyDer);
    await credentials.save(
      AUDIT_SIGNING_KEY_CREDENTIAL,
      JSON.stringify({ keyId, privateKey: Buffer.from(privateKeyDer).toString("base64") }),
    );
    return { backend: "software-ed25519", keyId, privateKeyDer, publicKeyDer, retired, notice };
  }

  function useHardware(record: HardwareRecord, notice?: string): SecureEnclaveAuditSigningKeyMaterial {
    keyBlob = record.keyBlob;
    return {
      backend: "secure-enclave-p256",
      keyId: record.keyId,
      publicKeyDer: record.publicKeyDer,
      retired: record.retired,
      ...(notice ? { notice } : {}),
    };
  }

  async function loadOrCreate(): Promise<AuditSigningKeyMaterial> {
    // A stored Secure Enclave key stays active even while the helper fails: signing then refuses.
    const first = readHardware(await credentials.load(AUDIT_SIGNING_HARDWARE_KEY_CREDENTIAL));
    if (first.kind === "ok") return useHardware(first.record);
    // Only one Host at a time decides: the others then find its key and adopt it.
    return exclusive(createUnderLock);
  }

  async function createUnderLock(): Promise<AuditSigningKeyMaterial> {
    const hardware = readHardware(await credentials.load(AUDIT_SIGNING_HARDWARE_KEY_CREDENTIAL));
    if (hardware.kind === "ok") return useHardware(hardware.record);
    const damaged = hardware.kind === "damaged" ? hardware : undefined;
    if (damaged) {
      logger.warn(undefined, "the stored Secure Enclave audit key record is damaged", {
        event: "audit_log.hardware_key_record_damaged",
        salvagedKeys: damaged.salvaged.length,
      });
    }
    const salvaged = damaged?.salvaged ?? [];
    const withDamage = (reason: string) => (damaged ? `${damagedNotice(damaged, false)} ${reason}` : reason);
    const enclave = options.secureEnclave;
    if (!enclave) {
      // The damaged record is left in place, so the next start with a helper replaces it.
      return loadOrCreateSoftware(
        withDamage(options.secureEnclaveMissingReason ?? new SecureEnclaveHelperUnavailableError().message),
        salvaged,
      );
    }
    let created;
    try {
      created = await enclave.createKey();
    } catch (error) {
      return loadOrCreateSoftware(withDamage(unavailableReason(error)), salvaged);
    }
    // Rotation: the software key's public key stays trusted for the entries it signed, after the
    // keys of a damaged record (which are older).
    const software = parseSoftware(await credentials.load(AUDIT_SIGNING_KEY_CREDENTIAL));
    const record: HardwareRecord = {
      keyId: auditKeyIdOf(created.publicKeyDer),
      publicKeyDer: created.publicKeyDer,
      keyBlob: created.keyBlob,
      retired: mergeRetired(salvaged, software ? [{ keyId: software.keyId, publicKeyDer: software.publicKeyDer }] : []),
    };
    if (damaged) {
      // Keep the damaged record before replacing it: it is the user's data.
      const contentId = createHash("sha256").update(damaged.raw).digest("hex").slice(0, 16);
      await credentials.save(`${DAMAGED_HARDWARE_RECORD_PREFIX}${contentId}`, damaged.raw);
    }
    await credentials.save(AUDIT_SIGNING_HARDWARE_KEY_CREDENTIAL, serializeHardware(record));
    // The retired private key is no longer needed by anyone.
    if (software) await credentials.delete(AUDIT_SIGNING_KEY_CREDENTIAL);
    return useHardware(record, damaged ? `${damagedNotice(damaged, true)} A new Secure Enclave key (${record.keyId}) signs new entries.` : undefined);
  }

  function get(): Promise<AuditSigningKeyMaterial> {
    pending ??= loadOrCreate().catch((error: unknown) => {
      pending = undefined;
      throw error;
    });
    return pending;
  }

  return {
    get,
    async sign(keyId, hash) {
      const key = await get();
      if (key.backend !== "secure-enclave-p256") {
        throw new Error("This Orvlet host does not sign the audit log with the Secure Enclave.");
      }
      if (keyId !== key.keyId) throw new Error("The requested key is not this host's active audit key.");
      if (hash.length !== 32) throw new Error("Audit entry hashes must be 32 bytes.");
      const enclave = options.secureEnclave;
      if (!enclave || !keyBlob) {
        throw new Error(
          `Secure Enclave signing is unavailable on this host: ${options.secureEnclaveMissingReason ?? new SecureEnclaveHelperUnavailableError().message} New entries are not signed.`,
        );
      }
      try {
        return await enclave.sign({ keyBlob, publicKeyDer: key.publicKeyDer }, hash);
      } catch (error) {
        throw new Error(`Secure Enclave signing is unavailable on this host: ${unavailableReason(error)} New entries are not signed.`);
      }
    },
  };
}

export interface AuditAnchor {
  seq: number;
  hash: string;
  keyId: string;
  signature: string;
}

function parseAnchor(stored: string | null): AuditAnchor | undefined {
  if (!stored) return undefined;
  try {
    const value = JSON.parse(stored) as Partial<AuditAnchor>;
    if (
      typeof value.seq !== "number" ||
      typeof value.hash !== "string" ||
      typeof value.keyId !== "string" ||
      typeof value.signature !== "string"
    ) {
      return undefined;
    }
    return { seq: value.seq, hash: value.hash, keyId: value.keyId, signature: value.signature };
  } catch {
    return undefined;
  }
}

/** The active key and, after a rotation, the retired ones. */
type AnchorKeys = { keyId: string; publicKeyDer: Uint8Array; retired?: readonly AuditRetiredKeyMaterial[] };

function signedBy(anchor: AuditAnchor, keys: readonly AuditRetiredKeyMaterial[]): boolean {
  const key = keys.find((candidate) => candidate.keyId === anchor.keyId);
  return key ? verifyAuditSignature(key.publicKeyDer, anchor.hash, anchor.signature) : false;
}

/**
 * The audit log's trust anchor (specs/audit-log.md): the newest signed entry this Host's agents
 * reported, kept in the credential store next to the key, outside the database the agent's
 * commands can write. Only a head signed with this Host's active key is kept, and only a newer one
 * replaces it, so a report cannot move the anchor backwards. An anchor signed by a key this Host
 * retired stays valid until a newer head arrives.
 */
export function createAuditAnchorStore(
  credentials: Pick<ICredentialService, "load" | "save">,
  keys: { get(): Promise<AnchorKeys> },
) {
  let queue: Promise<unknown> = Promise.resolve();
  const trusted = (key: AnchorKeys): AuditRetiredKeyMaterial[] => [
    ...(key.retired ?? []),
    { keyId: key.keyId, publicKeyDer: key.publicKeyDer },
  ];
  return {
    /** Keeps `head` when it is signed with this Host's active key and newer than the stored anchor. */
    record(head: AuditAnchor): Promise<boolean> {
      const next = queue.then(async () => {
        const key = await keys.get();
        if (!signedBy(head, [{ keyId: key.keyId, publicKeyDer: key.publicKeyDer }])) return false;
        const current = parseAnchor(await credentials.load(AUDIT_ANCHOR_CREDENTIAL));
        if (current && signedBy(current, trusted(key)) && current.seq >= head.seq) return true;
        await credentials.save(AUDIT_ANCHOR_CREDENTIAL, JSON.stringify(head));
        return true;
      });
      queue = next.catch(() => undefined);
      return next;
    },
    /** The stored anchor, when it is signed with this Host's active or a retired key. */
    async get(): Promise<AuditAnchor | undefined> {
      const key = await keys.get();
      const anchor = parseAnchor(await credentials.load(AUDIT_ANCHOR_CREDENTIAL));
      return anchor && signedBy(anchor, trusted(key)) ? anchor : undefined;
    },
  };
}
