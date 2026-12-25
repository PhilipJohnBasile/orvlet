// The native encrypted model vault helper (packages/desktop/native/model-vault): one JSON request on
// stdin, one JSON answer on stdout. Requests and answers never carry a passphrase or key.
import { spawn } from "node:child_process";
import { access, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute, join } from "node:path";
import { EncryptedModelVaultError, VAULT_ID_PATTERN } from "./encryptedModelVaults.js";
import type { AttachedImage, VaultHelperAvailability, VaultHelperPort } from "./encryptedModelVaults.js";

const outputLimit = 64 * 1024;
const codePattern = /^[a-z_]{1,48}$/u;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Runs one helper request. Its stderr is discarded; only a stable error code leaves this function. */
export function runVaultHelper(executable: string, request: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
  return new Promise((resolveResult, rejectResult) => {
    let settled = false;
    const finish = (error?: Error, payload?: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) rejectResult(error);
      else resolveResult(payload ?? {});
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executable, [], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    } catch {
      rejectResult(new EncryptedModelVaultError("helper_unavailable"));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(new EncryptedModelVaultError("operation_failed"));
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > outputLimit) {
        child.kill("SIGTERM");
        finish(new EncryptedModelVaultError("operation_failed"));
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    child.once("error", () => finish(new EncryptedModelVaultError("helper_unavailable")));
    child.once("close", () => {
      let payload: unknown;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        finish(new EncryptedModelVaultError("helper_unavailable"));
        return;
      }
      if (!isObject(payload)) {
        finish(new EncryptedModelVaultError("helper_unavailable"));
      } else if (payload.ok !== true) {
        const code = typeof payload.code === "string" && codePattern.test(payload.code) ? payload.code : "operation_failed";
        finish(new EncryptedModelVaultError(code));
      } else {
        finish(undefined, payload);
      }
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(JSON.stringify(request));
  });
}

/**
 * The helper reports the mount point as Foundation standardizes it (`/var/...` for `/private/var/...`),
 * so both sides are compared after resolving symbolic links.
 */
async function attachment(payload: Record<string, unknown>, mountPoint: string): Promise<AttachedImage> {
  const device = payload.device;
  const mounted = payload.mountPoint;
  if (typeof device !== "string" || !/^disk\d+$/u.test(device) || typeof mounted !== "string") {
    throw new EncryptedModelVaultError("image_attach_failed");
  }
  const [actual, expected] = await Promise.all([realpath(mounted), realpath(mountPoint)]).catch(() => {
    throw new EncryptedModelVaultError("image_attach_failed");
  });
  if (actual !== expected) throw new EncryptedModelVaultError("image_attach_failed");
  return { device, mountPath: mountPoint };
}

/**
 * The helper at `executable`. Creation can take minutes (a 1 TB sparse image is allocated lazily but
 * its encryption header is written up front) plus the time the person needs to authenticate.
 */
export function createVaultHelper(executable: string): VaultHelperPort {
  const run = async (request: Record<string, unknown>, timeoutMs: number) => {
    if (process.platform !== "darwin") throw new EncryptedModelVaultError("unsupported_platform");
    if (request.vaultId !== undefined && (typeof request.vaultId !== "string" || !VAULT_ID_PATTERN.test(request.vaultId))) {
      throw new EncryptedModelVaultError("invalid_request");
    }
    try {
      await access(executable, constants.X_OK);
    } catch {
      throw new EncryptedModelVaultError("helper_unavailable");
    }
    return runVaultHelper(executable, request, timeoutMs);
  };
  return {
    async availability(): Promise<VaultHelperAvailability> {
      const payload = await run({ op: "availability" }, 15_000);
      return {
        secureEnclave: payload.secureEnclave === true,
        authentication: typeof payload.authentication === "string" ? payload.authentication : "none",
      };
    },
    async create(request) {
      const payload = await run({ op: "create", ...request }, 15 * 60_000);
      return attachment(payload, request.mountPoint);
    },
    async unlock(request) {
      const payload = await run({ op: "unlock", ...request }, 5 * 60_000);
      return attachment(payload, request.mountPoint);
    },
    async rotate(request) {
      // The helper bounds the attachment check, authentication and passphrase change separately.
      await run({ op: "rotate", ...request }, 7 * 60_000);
    },
    async detach(imagePath) {
      const payload = await run({ op: "detach", imagePath }, 3 * 60_000);
      return typeof payload.detached === "number" ? payload.detached : 0;
    },
  };
}

/**
 * The packaged helper. A source (unpackaged) run may name another build in
 * ORVLET_MODEL_VAULT_HELPER, which acceptance runs use for the prompt-free test kit; a packaged app
 * ignores it.
 */
export function encryptedModelVaultHelperPath(
  app: { isPackaged: boolean; getAppPath(): string },
  env: NodeJS.ProcessEnv = process.env,
  resourcesPath: string = process.resourcesPath,
): string {
  if (app.isPackaged) return join(resourcesPath, "model-vault", "orvlet-model-vault");
  const override = env.ORVLET_MODEL_VAULT_HELPER?.trim();
  return override && isAbsolute(override) ? override : join(app.getAppPath(), "resources", "model-vault", "orvlet-model-vault");
}
