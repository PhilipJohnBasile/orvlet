// The Secure Enclave P-256 audit signer (specs/audit-log-secure-enclave-v153.md): runs the bundled
// `orvlet-audit-signing` helper, one JSON request per process. The helper returns public material,
// an opaque Secure Enclave key blob and signatures, never a private key.
import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";

const MAX_RESPONSE_BYTES = 4_096;
const HELPER_TIMEOUT_MS = 10_000;
const MAX_KEY_BLOB_BYTES = 2_048;

export type SecureEnclaveHelperRequest =
  | { operation: "create" }
  | { operation: "sign"; keyBlob: string; hashHex: string };

export type SecureEnclaveHelperResponse =
  | { ok: true; backend: "secure-enclave-p256"; operation: "create"; publicKeyX963: string; keyBlob: string }
  | { ok: true; backend: "secure-enclave-p256"; operation: "sign"; publicKeyX963: string; signature: string }
  | { ok: false; errorCode: string };

export interface SecureEnclaveKeyCreated {
  /** SPKI DER of the P-256 public key. */
  publicKeyDer: Uint8Array;
  /** The key's opaque `dataRepresentation`, usable only by this Mac's Secure Enclave. */
  keyBlob: Uint8Array;
}

export interface SecureEnclaveAuditSigner {
  readonly backend: "secure-enclave-p256";
  /** Creates a new non-exportable key in the Secure Enclave. */
  createKey(): Promise<SecureEnclaveKeyCreated>;
  /** ECDSA P-256 (DER) over SHA-256 of the 32 hash bytes, checked against `publicKeyDer`. */
  sign(key: { keyBlob: Uint8Array; publicKeyDer: Uint8Array }, hash: Uint8Array): Promise<Uint8Array>;
}

export class SecureEnclaveUnavailableError extends Error {
  constructor() {
    super("This Mac has no usable Secure Enclave.");
    this.name = "SecureEnclaveUnavailableError";
  }
}

export class SecureEnclaveHelperUnavailableError extends Error {
  constructor() {
    super("The Secure Enclave audit signing helper is not part of this installation.");
    this.name = "SecureEnclaveHelperUnavailableError";
  }
}

export type SecureEnclaveHelperRunner = (
  request: SecureEnclaveHelperRequest,
) => Promise<SecureEnclaveHelperResponse>;

function decodeBase64(value: unknown, minBytes: number, maxBytes: number): Buffer {
  if (typeof value !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) {
    throw new Error("The Secure Enclave audit helper returned malformed data.");
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.length < minBytes || bytes.length > maxBytes || bytes.toString("base64") !== value) {
    throw new Error("The Secure Enclave audit helper returned malformed data.");
  }
  return bytes;
}

/** A P-256 public key from its uncompressed X9.63 point. */
export function p256PublicKeyFromX963(point: Uint8Array): KeyObject {
  const bytes = Buffer.from(point);
  if (bytes.length !== 65 || bytes[0] !== 0x04) {
    throw new Error("The Secure Enclave audit helper returned an invalid P-256 public key.");
  }
  return createPublicKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: bytes.subarray(1, 33).toString("base64url"),
      y: bytes.subarray(33).toString("base64url"),
    },
  });
}

function asErrorCode(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,80}$/u.test(value) ? value : "helper-error";
}

function helperFailure(errorCode: unknown): Error {
  if (errorCode === "hardware-unavailable") return new SecureEnclaveUnavailableError();
  return new Error(`The Secure Enclave audit helper failed (${asErrorCode(errorCode)}).`);
}

function invokeHelper(executablePath: string, request: SecureEnclaveHelperRequest): Promise<SecureEnclaveHelperResponse> {
  if (!isAbsolute(executablePath)) return Promise.reject(new SecureEnclaveHelperUnavailableError());
  return new Promise((resolve, reject) => {
    const child = spawn(executablePath, [], {
      stdio: ["pipe", "pipe", "ignore"],
      env: { PATH: "/usr/bin:/bin" },
      windowsHide: true,
    });
    let stdout = "";
    let settled = false;
    const settle = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      callback();
    };
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      settle(() => reject(new Error("The Secure Enclave audit helper timed out.")));
    }, HELPER_TIMEOUT_MS);
    timeout.unref?.();

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (Buffer.byteLength(stdout, "utf8") + Buffer.byteLength(chunk, "utf8") > MAX_RESPONSE_BYTES) {
        child.kill("SIGKILL");
        settle(() => reject(new Error("The Secure Enclave audit helper response was too large.")));
        return;
      }
      stdout += chunk;
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      const failure = error.code === "ENOENT" || error.code === "EACCES"
        ? new SecureEnclaveHelperUnavailableError()
        : new Error("The Secure Enclave audit helper could not be started.");
      settle(() => reject(failure));
    });
    child.once("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        settle(() => reject(new Error("The Secure Enclave audit helper failed.")));
        return;
      }
      try {
        const parsed = JSON.parse(stdout) as unknown;
        if (!parsed || typeof parsed !== "object" || !("ok" in parsed)) throw new Error("Invalid response");
        settle(() => resolve(parsed as SecureEnclaveHelperResponse));
      } catch {
        settle(() => reject(new Error("The Secure Enclave audit helper returned an invalid response.")));
      }
    });
    child.stdin.once("error", () => {
      settle(() => reject(new Error("The Secure Enclave audit helper request could not be sent.")));
    });
    child.stdin.end(JSON.stringify(request));
  });
}

function publicKeyOf(response: { publicKeyX963?: unknown }): KeyObject {
  return p256PublicKeyFromX963(decodeBase64(response.publicKeyX963, 65, 65));
}

/** Calls the packaged native helper (or `runHelper` in tests). */
export function createSecureEnclaveAuditSigner(
  executablePath: string,
  runHelper: SecureEnclaveHelperRunner = (request) => invokeHelper(executablePath, request),
): SecureEnclaveAuditSigner {
  return {
    backend: "secure-enclave-p256",
    async createKey() {
      const response = await runHelper({ operation: "create" });
      if (response.ok === false) throw helperFailure(response.errorCode);
      if (response.ok !== true || response.backend !== "secure-enclave-p256" || response.operation !== "create") {
        throw new Error("The Secure Enclave audit helper did not create a key.");
      }
      const key = publicKeyOf(response);
      return {
        publicKeyDer: key.export({ format: "der", type: "spki" }),
        keyBlob: decodeBase64(response.keyBlob, 16, MAX_KEY_BLOB_BYTES),
      };
    },
    async sign(key, hash) {
      const digest = Buffer.from(hash);
      if (digest.length !== 32) throw new Error("Audit entry hashes must be 32 bytes.");
      const response = await runHelper({
        operation: "sign",
        keyBlob: Buffer.from(key.keyBlob).toString("base64"),
        hashHex: digest.toString("hex"),
      });
      if (response.ok === false) throw helperFailure(response.errorCode);
      if (response.ok !== true || response.backend !== "secure-enclave-p256" || response.operation !== "sign") {
        throw new Error("The Secure Enclave audit helper did not return a signature.");
      }
      const expected = createPublicKey({ key: Buffer.from(key.publicKeyDer), format: "der", type: "spki" });
      const returned = publicKeyOf(response).export({ format: "der", type: "spki" });
      if (!Buffer.from(returned).equals(Buffer.from(key.publicKeyDer))) {
        throw new Error("The Secure Enclave used a different key than this host's audit key.");
      }
      const signature = decodeBase64(response.signature, 8, 80);
      if (!verify("sha256", digest, expected, signature)) {
        throw new Error("The Secure Enclave audit helper signature did not match its public key.");
      }
      return signature;
    },
  };
}
