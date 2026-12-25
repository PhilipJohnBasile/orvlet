// A runner environment for tests (specs/cloud-environment-profiles.md): the unprivileged sshd from
// unprivilegedSshd.ts, a scratch SSH client configuration (its own key, known_hosts with the test
// host key, no agent), and a runner HOME whose Orvlet talks to a scripted model on 127.0.0.1.
// Neither ~/.ssh nor ~/.orvlet is used; the runner is this Mac.
import { mkdir, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { CLI_BUNDLE, REPO_ROOT, createIsolatedHome, runCli, type CliRun, type IsolatedHome } from "../../apps/orvlet-cli/packages/cli/test/headless-harness.ts";
import { startTestSshd, type TestSshd } from "./unprivilegedSshd.ts";

export const runnerTestsEnabled = process.env.ORVLET_TEST_SSHD === "1";

export interface TestRunner {
  sshd: TestSshd;
  local: IsolatedHome;
  sshConfig: string;
  /** Variables the runner's Orvlet needs to use the runner HOME and the scripted model. */
  runnerEnv: Record<string, string>;
  /** `node <bundle>`: how the runner starts Orvlet's CLI. */
  orvletCommand: string;
  cli(args: readonly string[], options?: { stdin?: string; cwd?: string; timeoutMs?: number }): Promise<CliRun>;
  /** Adds the environment `name` with the runner folder `directory` (home-relative or absolute). */
  addEnvironment(name: string, directory: string, extra?: readonly string[]): Promise<CliRun>;
  stop(): Promise<void>;
}

function providerConfig(modelPort: number) {
  return {
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [
          {
            providerId: "fixture",
            templateId: "local-openai-compatible",
            providerName: "Fixture",
            enabled: true,
            config: {
              group: "standard-personal",
              access: { type: "api-key" },
              api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${modelPort}/v1` },
              personalModelIds: ["fixture-model"],
            },
          },
        ],
      },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
      defaultModelSelection: { providerId: "fixture", modelId: "fixture-model" },
    },
  };
}

export async function startTestRunner(options: { localModelPort?: number; runnerModelPort?: number } = {}): Promise<TestRunner> {
  const sshd = await startTestSshd();
  const local = await createIsolatedHome(options.localModelPort);
  const remoteHome = sshd.home;
  await mkdir(join(remoteHome, ".orvlet", "v2"), { recursive: true });
  await mkdir(join(remoteHome, ".orvlet", "cli"), { recursive: true });
  const remoteProviderFile = join(remoteHome, ".orvlet", "v2", "provider_config.json");
  if (options.runnerModelPort !== undefined) {
    await writeFile(remoteProviderFile, JSON.stringify(providerConfig(options.runnerModelPort)));
  }
  await writeFile(join(sshd.dir, "known_hosts"), `[127.0.0.1]:${sshd.port} ${await sshd.publicKeyLine()}\n`);
  const sshConfig = join(sshd.dir, "ssh_config");
  await writeFile(
    sshConfig,
    [
      "Host runner",
      "  HostName 127.0.0.1",
      `  Port ${sshd.port}`,
      `  User ${userInfo().username}`,
      `  IdentityFile ${sshd.clientKey}`,
      "  IdentitiesOnly yes",
      "  IdentityAgent none",
      `  UserKnownHostsFile ${join(sshd.dir, "known_hosts")}`,
      "  GlobalKnownHostsFile /dev/null",
      "  StrictHostKeyChecking yes",
      "  UpdateHostKeys no",
      "  LogLevel ERROR",
      "",
    ].join("\n"),
  );
  const runnerEnv: Record<string, string> = {
    ORVLET_DATA_BASE_DIR: remoteHome,
    ORVLET_STORAGE_DIR: join(remoteHome, ".orvlet"),
    ORVLET_SESSION_DB_PATH: join(remoteHome, ".orvlet", "sessions.db"),
    ORVLET_BUILTIN_PROVIDER_CONFIG_FILE: join(REPO_ROOT, "config", "provider", "orvlet-builtin.json"),
    ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: remoteProviderFile,
    ORVLET_MCP_BRIDGE_FILE: join(remoteHome, "no-bridge", "bridge.json"),
    ORVLET_ENV: "test",
    ORVLET_TEST_KEYCHAIN_DIR: join(remoteHome, "test-keychain"),
    NO_COLOR: "1",
  };
  const orvletCommand = `${process.execPath} ${CLI_BUNDLE}`;
  // The CLI's own ssh never sees the user's agent.
  const env = { ...local.env };
  delete env.SSH_AUTH_SOCK;
  const cli = (args: readonly string[], run: { stdin?: string; cwd?: string; timeoutMs?: number } = {}) =>
    runCli(args, { env, cwd: run.cwd ?? local.workspace, ...(run.stdin !== undefined ? { stdin: run.stdin } : {}), ...(run.timeoutMs ? { timeoutMs: run.timeoutMs } : {}) });
  return {
    sshd,
    local,
    sshConfig,
    runnerEnv,
    orvletCommand,
    cli,
    addEnvironment: (name, directory, extra = []) =>
      cli([
        "env",
        "add",
        name,
        "--host",
        "runner",
        "--dir",
        directory,
        "--ssh-config",
        sshConfig,
        "--orvlet-command",
        orvletCommand,
        ...Object.entries(runnerEnv).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
        ...extra,
      ]),
    stop: async () => {
      await sshd.stop();
      await local.cleanup();
    },
  };
}
