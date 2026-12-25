// Helper path, key folder, socket and helper environment for Secure Enclave SSH keys
// (specs/ssh-agent-secure-enclave-v153-row-1155.md). Pure: no I/O, no Electron.
import { dirname, isAbsolute, join } from "node:path";

/** Source runs only: names another helper build (the prompt-free test kit in acceptance runs). */
export const SSH_SECURE_ENCLAVE_HELPER_OVERRIDE_ENV = "ORVLET_SSH_SECURE_ENCLAVE_HELPER";
/** The test kit's control variables, passed to the helper only with the override above. */
export const SSH_SECURE_ENCLAVE_TESTKIT_ENV = ["ORVLET_SSH_SECURE_ENCLAVE_TESTKIT_AUTH", "ORVLET_SSH_SECURE_ENCLAVE_TESTKIT_KEYS"] as const;

/** Where the Secure Enclave agent listens (under the settings folder). */
export function sshSecureEnclaveSocketPath(settingsFile: string): string {
  return join(dirname(settingsFile), "run", "ssh-secure-enclave", "agent.sock");
}

/** The key files' folder (under the settings folder). */
export function sshSecureEnclaveKeyDirectory(settingsFile: string): string {
  return join(dirname(settingsFile), "ssh-secure-enclave", "keys");
}

/**
 * The packaged helper. A source (unpackaged) run may name another build in
 * ORVLET_SSH_SECURE_ENCLAVE_HELPER; a packaged app ignores it. Computed without I/O.
 */
export function sshSecureEnclaveHelperPath(
  app: { isPackaged: boolean; getAppPath(): string },
  env: NodeJS.ProcessEnv = process.env,
  resourcesPath: string = process.resourcesPath,
): { path: string; override: boolean } {
  if (app.isPackaged) return { path: join(resourcesPath, "ssh-secure-enclave", "orvlet-ssh-secure-enclave"), override: false };
  const override = env[SSH_SECURE_ENCLAVE_HELPER_OVERRIDE_ENV]?.trim();
  if (override && isAbsolute(override)) return { path: override, override: true };
  return { path: join(app.getAppPath(), "resources", "ssh-secure-enclave", "orvlet-ssh-secure-enclave"), override: false };
}

/** The variables the helper receives besides PATH: the test kit's controls, only for an override. */
export function sshSecureEnclaveHelperEnv(override: boolean, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (!override) return {};
  const result: Record<string, string> = {};
  for (const name of SSH_SECURE_ENCLAVE_TESTKIT_ENV) {
    const value = env[name]?.trim();
    if (value && /^[a-z]{1,16}$/u.test(value)) result[name] = value;
  }
  return result;
}
