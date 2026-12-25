import { execFile } from "node:child_process";

export const SECURE_ENCLAVE_WRAP_ENV = "ORVLET_SECURE_ENCLAVE_WRAP_CREDENTIALS";
export const SECURE_ENCLAVE_PROOF_ENV = "ORVLET_SECURE_ENCLAVE_OWNER_PROOF";
export type LocalHardwareProof = "disabled" | "unavailable" | "failed" | "local-signature-verified";

export function decodeCanonicalBase64(value: string): Buffer | null {
  const bytes = Buffer.from(value, "base64");
  return bytes.length && bytes.toString("base64") === value ? bytes : null;
}

export function createDesktopSecureEnclave(helperPath: () => string | null) {
  let ownerProof: AbortController | undefined;

  function run(command: string, input?: Buffer, signal?: AbortSignal): Promise<{ result: string; data?: Buffer }> {
    const path = helperPath();
    if (!path) return Promise.resolve({ result: "unavailable" });
    return new Promise((resolve) => {
      const child = execFile(path, [command], { timeout: 120_000, maxBuffer: 2_000_000, ...(signal ? { signal } : {}) }, (error, stdout) => {
        if (error) {
          resolve({ result: (error as NodeJS.ErrnoException).code === "ENOENT" ? "unavailable" : "failed" });
          return;
        }
        try {
          const response: unknown = JSON.parse(stdout);
          if (response && typeof response === "object" && "result" in response && typeof response.result === "string") {
            const data = "data" in response && typeof response.data === "string"
              ? decodeCanonicalBase64(response.data)
              : null;
            resolve({ result: response.result, ...(data ? { data } : {}) });
            return;
          }
        } catch {
          // Invalid responses fail closed.
        }
        resolve({ result: "failed" });
      });
      child.stdin?.on("error", () => { /* The exit outcome handles an early helper shutdown. */ });
      child.stdin?.end(input);
    });
  }

  async function transform(command: "wrap" | "unwrap", input: Buffer): Promise<Buffer> {
    const limit = command === "wrap" ? 512 * 1024 : 1024 * 1024;
    if (!input.length || input.length > limit) throw new Error("Invalid hardware credential size.");
    const response = await run(`hardware-${command}`, input);
    const expected = command === "wrap" ? "wrapped" : "unwrapped";
    if (response.result !== expected || !response.data) throw new Error("Secure Enclave credential storage is unavailable.");
    return response.data;
  }

  return {
    wrap: (input: Buffer) => transform("wrap", input),
    unwrap: (input: Buffer) => transform("unwrap", input),
    async verifyOwnerPresence(): Promise<Exclude<LocalHardwareProof, "disabled">> {
      if (ownerProof) return "failed";
      const controller = new AbortController();
      ownerProof = controller;
      try {
        const { result } = await run("hardware-proof", undefined, controller.signal);
        return result === "local-signature-verified" || result === "unavailable" ? result : "failed";
      } finally {
        ownerProof = undefined;
      }
    },
    cancelOwnerProof() {
      ownerProof?.abort();
    },
  };
}
