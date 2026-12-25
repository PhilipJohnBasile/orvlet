// Executes the Secure Enclave SSH key helper (packages/desktop/native/ssh-secure-enclave) one bounded
// JSON request at a time (specs/ssh-agent-secure-enclave-v153-row-1155.md, "Helper").
import { spawn, type ChildProcess } from "node:child_process";
import { isAbsolute } from "node:path";

const HELPER_TIMEOUT_MS = 120_000;
const MAX_HELPER_OUTPUT_BYTES = 512 * 1024;

export interface SecureEnclaveIdentity {
  id: string;
  /** ANSI X9.63 uncompressed NIST P-256 public point. */
  publicKey: Buffer;
  comment: string;
}

type HelperAnswer =
  | { ok: true; identity: { id: string; publicKey: string; comment: string } }
  | { ok: true; identities: Array<{ id: string; publicKey: string; comment: string }> }
  | { ok: true; signature: string }
  | { ok: true; secureEnclave: boolean; biometry: boolean }
  | { ok: false; code?: string; error?: string };

/** The helper's stable codes as English messages; an unknown code gets a generic message. */
export const SECURE_ENCLAVE_HELPER_MESSAGES: Readonly<Record<string, string>> = {
  invalid_request: "The Secure Enclave helper refused an invalid request.",
  secure_enclave_unavailable: "This Mac has no Secure Enclave that Orvlet can use.",
  biometry_unavailable: "Touch ID is not available on this Mac right now (no enrolled finger, or locked after failed attempts).",
  authentication_cancelled: "Touch ID was cancelled; nothing was signed.",
  authentication_failed: "Touch ID did not match; nothing was signed.",
  key_missing: "That Secure Enclave key file is missing.",
  key_invalid: "That Secure Enclave key file is unreadable or changed.",
  foreign_key: "That key was not created by this helper on this Mac, so it was not used.",
  io_failed: "The Secure Enclave key folder could not be read or written.",
};

export function secureEnclaveHelperMessage(code: unknown): string {
  return (typeof code === "string" && SECURE_ENCLAVE_HELPER_MESSAGES[code]) || "The Secure Enclave helper failed.";
}

export interface SecureEnclaveAvailability {
  secureEnclave: boolean;
  biometry: boolean;
}

export interface SecureEnclaveNativeHelper {
  /** Optional: whether this Mac can make and use Touch ID-bound keys now; shows nothing. */
  availability?(): Promise<SecureEnclaveAvailability>;
  list(): Promise<SecureEnclaveIdentity[]>;
  generate(): Promise<SecureEnclaveIdentity>;
  sign(id: string, data: Buffer, signal?: AbortSignal): Promise<Buffer>;
  close(): Promise<void>;
}

function parseIdentity(value: unknown): SecureEnclaveIdentity {
  if (!value || typeof value !== "object") throw new Error("The Secure Enclave helper returned an invalid identity.");
  const item = value as Record<string, unknown>;
  if (typeof item.id !== "string" || !/^app\.orvlet\.ssh\.secureenclave\.[0-9a-f-]{36}$/u.test(item.id)) {
    throw new Error("The Secure Enclave helper returned an invalid key identifier.");
  }
  if (typeof item.publicKey !== "string" || typeof item.comment !== "string" || item.comment.length > 200) {
    throw new Error("The Secure Enclave helper returned invalid public key data.");
  }
  const publicKey = Buffer.from(item.publicKey, "base64");
  if (publicKey.length !== 65 || publicKey[0] !== 4 || publicKey.toString("base64") !== item.publicKey) {
    throw new Error("The Secure Enclave helper returned an invalid P-256 public key.");
  }
  return { id: item.id, publicKey, comment: item.comment };
}

export function createSecureEnclaveNativeHelper(options: {
  executablePath: string;
  /** Absolute folder of the key files (Main-owned). */
  keyDirectory: string;
  timeoutMs?: number;
  /**
   * Extra variables for the helper, read at each spawn. Main passes only the test kit's two control
   * variables, and only for a source run that names the test kit; otherwise the helper gets PATH only.
   */
  extraEnv?: () => Record<string, string>;
}): SecureEnclaveNativeHelper {
  if (!isAbsolute(options.keyDirectory)) throw new Error("The Secure Enclave key folder must be an absolute path.");
  const children = new Set<ChildProcess>();
  let disposed = false;
  const run = async (request: Record<string, string>, signal?: AbortSignal): Promise<HelperAnswer> => {
    return new Promise((resolve, reject) => {
      if (disposed || signal?.aborted) {
        reject(new Error("The Secure Enclave helper request was canceled."));
        return;
      }
      const child = spawn(options.executablePath, [], {
        stdio: ["pipe", "pipe", "ignore"],
        env: { ...options.extraEnv?.(), PATH: "/usr/bin:/bin" },
      });
      children.add(child);
      const chunks: Buffer[] = [];
      let outputSize = 0;
      let settled = false;
      let forceKill: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: Error, answer?: HelperAnswer) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (error) reject(error);
        else if (!answer) reject(new Error("The Secure Enclave helper gave no answer."));
        else if (answer.ok !== true) reject(new Error(secureEnclaveHelperMessage(answer.code)));
        else resolve(answer);
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(new Error("The Secure Enclave helper did not finish before its deadline."));
      }, options.timeoutMs ?? HELPER_TIMEOUT_MS);
      timer.unref?.();
      const abort = () => {
        child.kill("SIGTERM");
        forceKill = setTimeout(() => child.kill("SIGKILL"), 500);
        forceKill.unref?.();
        finish(new Error("The Secure Enclave signing request was canceled."));
      };
      signal?.addEventListener("abort", abort, { once: true });
      child.on("error", (error) => finish(new Error(`The Secure Enclave helper could not start: ${error.message}`)));
      child.stdout.on("data", (chunk: Buffer) => {
        outputSize += chunk.length;
        if (outputSize > MAX_HELPER_OUTPUT_BYTES) {
          child.kill("SIGKILL");
          finish(new Error("The Secure Enclave helper returned too much data."));
          return;
        }
        chunks.push(Buffer.from(chunk));
      });
      child.stdin.on("error", () => undefined);
      child.once("close", (code) => {
        children.delete(child);
        if (forceKill) clearTimeout(forceKill);
        let answer: HelperAnswer;
        try {
          const output = Buffer.concat(chunks).toString("utf8");
          const lines = output.split(/\r?\n/u).filter((line) => line.length > 0);
          if (lines.length !== 1) throw new Error("unreadable");
          answer = JSON.parse(lines[0]!) as HelperAnswer;
          if (!answer || typeof answer !== "object") throw new Error("unreadable");
        } catch {
          finish(new Error(code === 0 ? "The Secure Enclave helper gave an unreadable answer." : "The Secure Enclave helper exited without completing the operation."));
          return;
        }
        // A failure answer exits non-zero; a success answer must exit zero.
        if (answer.ok === true && code !== 0) {
          finish(new Error("The Secure Enclave helper exited without completing the operation."));
          return;
        }
        finish(undefined, answer);
      });
      child.stdin.end(`${JSON.stringify({ ...request, keyDir: options.keyDirectory })}\n`);
    });
  };

  return {
    async availability() {
      const answer = await run({ op: "availability" });
      if (!("secureEnclave" in answer) || typeof answer.secureEnclave !== "boolean" || typeof answer.biometry !== "boolean") {
        throw new Error("The Secure Enclave helper returned an invalid availability answer.");
      }
      return { secureEnclave: answer.secureEnclave, biometry: answer.biometry };
    },
    async list() {
      const answer = await run({ op: "list" });
      if (!("identities" in answer) || !Array.isArray(answer.identities) || answer.identities.length > 256) {
        throw new Error("The Secure Enclave helper returned an invalid identity list.");
      }
      return answer.identities.map(parseIdentity);
    },
    async generate() {
      const answer = await run({ op: "generate" });
      if (!("identity" in answer)) throw new Error("The Secure Enclave helper returned no generated identity.");
      return parseIdentity(answer.identity);
    },
    async sign(id, data, signal) {
      if (data.length > 256 * 1024) throw new Error("The SSH signature request is too large.");
      const answer = await run({ op: "sign", id, data: data.toString("base64") }, signal);
      if (!("signature" in answer) || typeof answer.signature !== "string") throw new Error("The Secure Enclave helper returned no signature.");
      const signature = Buffer.from(answer.signature, "base64");
      if (signature.length < 8 || signature.length > 80 || signature.toString("base64") !== answer.signature) {
        throw new Error("The Secure Enclave helper returned an invalid ECDSA signature.");
      }
      return signature;
    },
    async close() {
      if (disposed) return;
      disposed = true;
      const active = Array.from(children);
      const finished = active.map((child) => new Promise<void>((done) => child.once("close", () => done())));
      for (const child of active) child.kill("SIGTERM");
      const forceKill = setTimeout(() => {
        for (const child of active) if (children.has(child)) child.kill("SIGKILL");
      }, 500);
      forceKill.unref?.();
      await Promise.all(finished);
      clearTimeout(forceKill);
    },
  };
}
