// A runner environment in a separate Linux machine for tests (specs/remote-scheduled-routines.md,
// row 793): a disposable container with its own sshd, its own cron daemon, its own `runner` user and
// its own Node.js, reached from this Mac only over SSH on 127.0.0.1. The built CLI bundle is copied
// in; nothing is shared with this Mac's HOME, ~/.ssh, ~/.orvlet or crontab. The container's model
// requests go to its own loopback, relayed to a model on this Mac's loopback through the container
// host gateway (host.docker.internal).
//
// Enabled with ORVLET_TEST_RUNNER_CONTAINER_IMAGE=<image>: an image (for example built from
// ubuntu:24.04) that has sshd, cron, crontab, ps and Node.js >= the repository floor at
// /usr/local/bin/node, and a `runner` account that may log in with a key. DOCKER_HOST selects the
// Docker daemon (for example Colima's socket). The container and its scratch keys are removed by stop().
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { CLI_BUNDLE, REPO_ROOT, createIsolatedHome, runCli, type CliRun, type IsolatedHome } from "../../apps/orvlet-cli/packages/cli/test/headless-harness.ts";

const exec = promisify(execFile);

export const containerRunnerImage = process.env.ORVLET_TEST_RUNNER_CONTAINER_IMAGE?.trim() || undefined;

export const RUNNER_HOME = "/home/runner";

export interface ContainerRunner {
  name: string;
  port: number;
  local: IsolatedHome;
  sshConfig: string;
  runnerEnv: Record<string, string>;
  orvletCommand: string;
  cli(args: readonly string[], options?: { stdin?: string; cwd?: string; timeoutMs?: number }): Promise<CliRun>;
  addEnvironment(name: string, directory: string, extra?: readonly string[]): Promise<CliRun>;
  /** Runs a command inside the container (as `runner` unless `user` is given). */
  shell(script: string, user?: string): Promise<{ code: number; stdout: string; stderr: string }>;
  /** The container's own host name (what a run on it records as `host`). */
  hostname(): Promise<string>;
  /** Stops the machine (sshd, cron and every process end), keeping its disk. */
  powerOff(): Promise<void>;
  /** Boots the stopped machine again: sshd and cron start, nothing else does. */
  powerOn(): Promise<void>;
  /** A reboot: every process is killed, the disk is kept, sshd and cron start again. */
  restart(): Promise<void>;
  stop(): Promise<void>;
}

async function docker(args: readonly string[], timeoutMs = 120_000): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await exec("docker", [...args], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof failure.code === "number" ? failure.code : 1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? String(error) };
  }
}

async function mustDocker(args: readonly string[], timeoutMs?: number): Promise<string> {
  const result = await docker(args, timeoutMs);
  if (result.code !== 0) throw new Error(`docker ${args[0]} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

async function freeLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

// The boot script: install the test client key, create host keys, start cron, run sshd. It runs on
// every container start, so a restart is a reboot of this machine.
const BOOT = [
  "set -e",
  "install -d -m 700 -o runner -g runner /home/runner/.ssh",
  "printf '%s\\n' \"$ORVLET_TEST_AUTHORIZED_KEY\" > /home/runner/.ssh/authorized_keys",
  "chown runner:runner /home/runner/.ssh/authorized_keys && chmod 600 /home/runner/.ssh/authorized_keys",
  "ssh-keygen -A >/dev/null",
  "mkdir -p /run/sshd",
  // The runner's model is on its own loopback, as a model server on a real runner would be: a
  // forwarder relays 127.0.0.1:<port> to the scripted model on the test machine.
  "if [ -n \"$ORVLET_TEST_MODEL_PORT\" ]; then",
  "  nohup /usr/local/bin/node -e \"const n=require('node:net');const p=Number(process.env.ORVLET_TEST_MODEL_PORT);n.createServer(c=>{const u=n.connect(p,'host.docker.internal');c.pipe(u).pipe(c);u.on('error',()=>c.destroy());c.on('error',()=>u.destroy());}).listen(p,'127.0.0.1')\" >/dev/null 2>&1 &",
  "fi",
  "cron",
  "exec /usr/sbin/sshd -D -e",
].join("\n");

function providerConfig(modelPort: number, modelProperties?: Record<string, unknown>) {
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
      modelConfigRules: {
        providerModelRules: modelProperties
          ? [{ providerId: "fixture", modelId: "fixture-model", config: { properties: modelProperties } }]
          : [],
        manualProviderModelRules: [],
      },
      defaultModelSelection: { providerId: "fixture", modelId: "fixture-model" },
    },
  };
}

async function waitForSsh(name: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const probe = await docker(["exec", name, "sh", "-c", "pgrep -x sshd >/dev/null && pgrep -x cron >/dev/null"]);
    if (probe.code === 0) return;
    if (Date.now() > deadline) throw new Error(`The runner container did not start sshd and cron: ${probe.stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

export async function startContainerRunner(options: {
  image: string;
  /** The scripted model's port on this Mac; absent for a runner that needs no model relay. */
  runnerModelPort?: number;
  /** Copy the built CLI and its provider configuration in (default true). */
  withCli?: boolean;
  /** More `docker create` arguments (read-only model mounts, memory limits). */
  extraCreateArgs?: readonly string[];
  /** Model properties for the runner's model (for example `{ promptProfile: "full" }`). */
  modelProperties?: Record<string, unknown>;
}): Promise<ContainerRunner> {
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-container-runner-"));
  const name = `orvlet-test-runner-${randomBytes(4).toString("hex")}`;
  const port = await freeLoopbackPort();
  const clientKey = join(scratch, "client_key");
  await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "orvlet-container-runner-test", "-f", clientKey]);
  const publicKey = (await readFile(`${clientKey}.pub`, "utf8")).trim();
  let created = false;
  try {
    await mustDocker([
      "create", "--name", name, "--hostname", name, "-p", `127.0.0.1:${port}:22`,
      "-e", `ORVLET_TEST_AUTHORIZED_KEY=${publicKey}`,
      ...(options.runnerModelPort !== undefined ? ["-e", `ORVLET_TEST_MODEL_PORT=${options.runnerModelPort}`] : []),
      ...(options.extraCreateArgs ?? []),
      options.image, "bash", "-c", BOOT,
    ]);
    created = true;
    const withCli = options.withCli !== false;
    if (withCli) {
      await mustDocker(["cp", dirname(CLI_BUNDLE), `${name}:/opt/orvlet-cli`]);
      await mustDocker(["cp", join(REPO_ROOT, "config", "provider", "orvlet-builtin.json"), `${name}:/opt/orvlet-cli/orvlet-builtin.json`]);
    }
    await mustDocker(["start", name]);
    await waitForSsh(name);
    const providerFile = `${RUNNER_HOME}/.orvlet/v2/provider_config.json`;
    if (withCli && options.runnerModelPort !== undefined) {
      const providerJson = JSON.stringify(providerConfig(options.runnerModelPort, options.modelProperties));
      const setup = await docker(["exec", "-u", "runner", "-e", `PROVIDER_JSON=${providerJson}`, name, "sh", "-c",
        `mkdir -p ${RUNNER_HOME}/.orvlet/v2 ${RUNNER_HOME}/.orvlet/cli && printf '%s' "$PROVIDER_JSON" > ${providerFile}`]);
      if (setup.code !== 0) throw new Error(`Could not write the runner's provider configuration: ${setup.stderr}`);
    }
    const hostKey = (await mustDocker(["exec", name, "cat", "/etc/ssh/ssh_host_ed25519_key.pub"])).trim().split(/\s+/u).slice(0, 2).join(" ");
    await writeFile(join(scratch, "known_hosts"), `[127.0.0.1]:${port} ${hostKey}\n`);
    const sshConfig = join(scratch, "ssh_config");
    await writeFile(
      sshConfig,
      [
        "Host runner",
        "  HostName 127.0.0.1",
        `  Port ${port}`,
        "  User runner",
        `  IdentityFile ${clientKey}`,
        "  IdentitiesOnly yes",
        "  IdentityAgent none",
        `  UserKnownHostsFile ${join(scratch, "known_hosts")}`,
        "  GlobalKnownHostsFile /dev/null",
        "  StrictHostKeyChecking yes",
        "  UpdateHostKeys no",
        "  ConnectTimeout 10",
        "  LogLevel ERROR",
        "",
      ].join("\n"),
    );
    const local = await createIsolatedHome();
    const runnerEnv: Record<string, string> = {
      ORVLET_DATA_BASE_DIR: RUNNER_HOME,
      ORVLET_STORAGE_DIR: `${RUNNER_HOME}/.orvlet`,
      ORVLET_SESSION_DB_PATH: `${RUNNER_HOME}/.orvlet/sessions.db`,
      ORVLET_BUILTIN_PROVIDER_CONFIG_FILE: "/opt/orvlet-cli/orvlet-builtin.json",
      ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: providerFile,
      ORVLET_MCP_BRIDGE_FILE: `${RUNNER_HOME}/no-bridge/bridge.json`,
      ORVLET_ENV: "test",
      ORVLET_TEST_KEYCHAIN_DIR: `${RUNNER_HOME}/test-keychain`,
      NO_COLOR: "1",
    };
    const orvletCommand = "/usr/local/bin/node /opt/orvlet-cli/orvlet.cjs";
    const env = { ...local.env };
    delete env.SSH_AUTH_SOCK;
    const cli = (args: readonly string[], run: { stdin?: string; cwd?: string; timeoutMs?: number } = {}) =>
      runCli(args, { env, cwd: run.cwd ?? local.workspace, ...(run.stdin !== undefined ? { stdin: run.stdin } : {}), ...(run.timeoutMs ? { timeoutMs: run.timeoutMs } : {}) });
    const shell = (script: string, user = "runner") => docker(["exec", "-u", user, name, "bash", "-c", script]);
    return {
      name,
      port,
      local,
      sshConfig,
      runnerEnv,
      orvletCommand,
      cli,
      shell,
      hostname: async () => (await mustDocker(["exec", name, "hostname"])).trim(),
      addEnvironment: (envName, directory, extra = []) =>
        cli([
          "env", "add", envName, "--host", "runner", "--dir", directory, "--ssh-config", sshConfig,
          "--orvlet-command", orvletCommand,
          ...Object.entries(runnerEnv).flatMap(([key, value]) => ["--env", `${key}=${value}`]),
          ...extra,
        ]),
      powerOff: async () => {
        await mustDocker(["stop", "-t", "2", name]);
      },
      powerOn: async () => {
        await mustDocker(["start", name]);
        await waitForSsh(name);
      },
      restart: async () => {
        await mustDocker(["restart", "-t", "0", name]);
        await waitForSsh(name);
      },
      stop: async () => {
        await docker(["rm", "-f", name]);
        await local.cleanup();
        await rm(scratch, { recursive: true, force: true });
      },
    };
  } catch (error) {
    if (created) await docker(["rm", "-f", name]);
    await rm(scratch, { recursive: true, force: true });
    throw error;
  }
}
