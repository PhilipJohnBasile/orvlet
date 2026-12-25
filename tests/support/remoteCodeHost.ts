// An existing SSH destination as a remote code-mode runner (specs/remote-code-mode.md,
// "Verification", second mode). The owner names a destination already set up for their own ssh (a
// second user account on this Mac or a second Mac) with ORVLET_TEST_REMOTE_CODE_HOST; the built CLI
// runs on a disposable local HOME and reaches it through the owner's ssh configuration, keys,
// known_hosts and agent. Nothing here creates accounts, keys or host keys, or edits ssh configuration.
// The only things written on the runner are the runner folder (if missing) and one test file in it,
// which is removed again at the end.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { createIsolatedHome, runCli, type CliRun, type IsolatedHome } from "../../apps/orvlet-cli/packages/cli/test/headless-harness.ts";
import {
  parseRunnerEnvironment,
  shFolder,
  sshArguments,
  writeRunnerEnvironments,
  type RunnerEnvironment,
} from "../../packages/shared/src/node/runner-environments/index.ts";

export const externalCodeHostDestination = process.env.ORVLET_TEST_REMOTE_CODE_HOST?.trim() || undefined;

export interface SshResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface ExternalCodeHost {
  destination: string;
  folder: string;
  nodeCommand: string;
  sshConfig?: string;
  receiptPath: string;
  /** The code-mode runner as saved in the local runner-environments.json. */
  environment: RunnerEnvironment;
  local: IsolatedHome;
  /** A random line only the runner's file contains. */
  token: string;
  remoteOnlyName: string;
  cli(args: readonly string[], options?: { timeoutMs?: number }): Promise<CliRun>;
  /** One command in the runner's login shell, over the same hardened ssh options the CLI uses. */
  ssh(remoteCommand: string, options?: { input?: string; timeoutMs?: number }): Promise<SshResult>;
  /** Creates the runner folder if missing and writes the remote-only file; returns the runner's Node version. */
  prepare(): Promise<{ folderCreated: boolean; nodeVersion: string }>;
  stop(): Promise<void>;
}

export function sshOnce(environment: RunnerEnvironment, remoteCommand: string, options: { input?: string; timeoutMs?: number } = {}): Promise<SshResult> {
  return new Promise((resolve) => {
    const child = execFile(
      "ssh",
      [...sshArguments(environment), remoteCommand],
      { encoding: "utf8", timeout: options.timeoutMs ?? 60_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error ? (typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : null) : 0;
        resolve({ code, stdout, stderr });
      },
    );
    child.stdin?.end(options.input ?? "");
  });
}

export async function startExternalCodeHost(): Promise<ExternalCodeHost> {
  const destination = externalCodeHostDestination;
  if (!destination) throw new Error("ORVLET_TEST_REMOTE_CODE_HOST is not set");
  const folder = process.env.ORVLET_TEST_REMOTE_CODE_FOLDER?.trim() || "~/orvlet-remote-code-test";
  const nodeCommand = process.env.ORVLET_TEST_REMOTE_CODE_NODE?.trim() || "node";
  const sshConfig = process.env.ORVLET_TEST_REMOTE_CODE_SSH_CONFIG?.trim() || undefined;
  const receiptPath =
    process.env.ORVLET_TEST_REMOTE_CODE_RECEIPT?.trim() || join(tmpdir(), `orvlet-remote-code-receipt-${Date.now()}.json`);
  // The same runtime validator as Settings and `orvlet env add`.
  const environment = parseRunnerEnvironment({
    name: "code",
    host: destination,
    directory: folder,
    codeMode: true,
    nodeCommand,
    description: "Owner code-mode runner",
    ...(sshConfig ? { sshConfigFile: sshConfig } : {}),
  });
  const down = parseRunnerEnvironment({ ...environment, name: "down", port: 1, description: "Closed port" });
  const local = await createIsolatedHome();
  await writeRunnerEnvironments(join(local.home, ".orvlet", "cli", "runner-environments.json"), [environment, down]);
  // RemoteRunCode runs without asking; every other tool keeps the default headless approvals.
  await writeFile(join(local.home, ".orvlet", "cli", "config.json"), JSON.stringify({ permission: { allowedTools: ["RemoteRunCode"] } }));
  await writeFile(join(local.workspace, "local.txt"), "a local file\n");
  // The owner's own ssh agent (ssh reads ~/.ssh from the account's passwd entry, not HOME).
  const env = { ...local.env, ...(process.env.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK } : {}), USER: userInfo().username, LOGNAME: userInfo().username };
  const token = `remote-only ${randomBytes(12).toString("hex")}`;
  const remoteOnlyName = "orvlet-remote-only.txt";
  const ssh = (remoteCommand: string, options: { input?: string; timeoutMs?: number } = {}) => sshOnce(environment, remoteCommand, options);
  const quotedFolder = shFolder(folder);
  let folderCreated = false;
  let prepared = false;
  const prepare = async () => {
    const made = await ssh(
      `if [ -d ${quotedFolder} ]; then echo existed; else mkdir -p ${quotedFolder} && echo created; fi && cat > ${quotedFolder}/${remoteOnlyName} && cd ${quotedFolder} && exec ${nodeCommand} --version`,
      { input: `${token}\n` },
    );
    if (made.code !== 0) {
      throw new Error(`Could not prepare ${destination}:${folder} over ssh (exit ${made.code}): ${made.stderr.trim()}`);
    }
    const [state, version] = made.stdout.trim().split(/\r?\n/u);
    folderCreated = state === "created";
    prepared = true;
    return { folderCreated, nodeVersion: version ?? "" };
  };
  return {
    destination,
    folder,
    nodeCommand,
    ...(sshConfig ? { sshConfig } : {}),
    receiptPath,
    environment,
    local,
    token,
    remoteOnlyName,
    cli: (args, run = {}) => runCli(args, { env, cwd: local.workspace, ...(run.timeoutMs ? { timeoutMs: run.timeoutMs } : {}) }),
    ssh,
    prepare,
    stop: async () => {
      // Only what this run wrote: the test file, and the folder when this run created it (if empty).
      if (prepared) {
        await ssh(`rm -f ${quotedFolder}/${remoteOnlyName}${folderCreated ? `; rmdir ${quotedFolder} 2>/dev/null` : ""}; true`).catch(() => undefined);
      }
      await local.cleanup();
    },
  };
}

/** The local account's real home, for "not this account" checks. */
export const localAccountHome = homedir();
