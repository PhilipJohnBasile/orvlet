import { spawn } from "node:child_process";
import { resolveKeychainBackend, type KeychainBackend } from "./keychain-cipher.js";
import { LINUX_SECRET_SERVICE_SCRIPT } from "./linux-secret-service-script.js";

export const LINUX_SECRET_SERVICE_UNAVAILABLE_MESSAGE = "Linux OS credential storage is unavailable or locked. Install Python 3, PyGObject and the libsecret Secret-1 binding; configure and unlock your session Secret Service default collection, then restart the service. Existing credentials were preserved.";
type NativeResult = { state: "missing" } | { state: "present"; value?: string };

/** A native libsecret adapter. Overrides are explicit test inputs, never production defaults. */
export function createLinuxSecretServiceBackend(options: {
  env?: NodeJS.ProcessEnv;
  python?: string;
  runtimeDirectory?: string;
  timeoutMs?: number;
} = {}): KeychainBackend {
  const env = options.env ?? process.env;
  const execute = (operation: "read" | "create", service: string, account: string, secret?: string): Promise<NativeResult> =>
    new Promise((resolve, reject) => {
      const child = spawn(options.python ?? "/usr/bin/python3", ["-I", "-c", LINUX_SECRET_SERVICE_SCRIPT], {
        env, stdio: ["pipe", "pipe", "ignore"],
      });
      let output = "";
      let failed = false;
      const fail = () => { failed = true; child.kill("SIGKILL"); };
      const timer = setTimeout(fail, options.timeoutMs ?? 15_000);
      child.stdout.on("data", (chunk: Buffer) => {
        if (Buffer.byteLength(output) + chunk.length > 8192) { fail(); return; }
        output += chunk.toString("utf8");
      });
      child.stdin.on("error", fail);
      child.once("error", () => { failed = true; });
      child.once("close", (code) => {
        clearTimeout(timer);
        if (failed || code !== 0) { reject(new Error(LINUX_SECRET_SERVICE_UNAVAILABLE_MESSAGE)); return; }
        try {
          const result: unknown = JSON.parse(output);
          if (!result || typeof result !== "object" || !("state" in result)) throw new Error();
          if (operation === "read" && result.state === "missing") { resolve({ state: "missing" }); return; }
          if (result.state !== "present") throw new Error();
          if (operation === "create") { resolve({ state: "present" }); return; }
          if (!("value" in result) || typeof result.value !== "string" || !result.value) throw new Error();
          resolve({ state: "present", value: result.value });
        } catch { reject(new Error(LINUX_SECRET_SERVICE_UNAVAILABLE_MESSAGE)); }
      });
      child.stdin.end(JSON.stringify({ operation, service, account, secret,
        runtimeDirectory: options.runtimeDirectory ?? `/run/user/${process.getuid?.()}` }));
    });
  return {
    async read(service, account) {
      const result = await execute("read", service, account);
      return result.state === "missing" ? null : result.value!;
    },
    async create(service, account, secret) { await execute("create", service, account, secret); },
  };
}

/** Service-only selection: ordinary CLI auto/encrypted-file records keep their existing backend. */
export function resolveServiceKeychainBackend(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): KeychainBackend | undefined {
  if (platform !== "linux") return resolveKeychainBackend(env, platform);
  if (env.ORVLET_ENV === "test") {
    const python = env.ORVLET_TEST_SECRET_SERVICE_PYTHON;
    const runtimeDirectory = env.ORVLET_TEST_SECRET_SERVICE_RUNTIME_DIR;
    if (python && runtimeDirectory) return createLinuxSecretServiceBackend({ env, python, runtimeDirectory });
    return resolveKeychainBackend(env, platform);
  }
  return createLinuxSecretServiceBackend({ env });
}
