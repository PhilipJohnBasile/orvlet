// A user-owned training runner for tests (rows 1554, 1562, 1564; specs/runner-training-jobs-row-1562.md):
// a disposable Linux container built from tests/support/training-runner-image, with its own sshd and
// `runner` account, reached from this Mac only over SSH on 127.0.0.1 with a pinned host key. The test
// HOME is isolated: its ~/.orvlet/cli/runner-environments.json names the container and nothing else,
// and nothing is read from or written to this Mac's ~/.ssh or ~/.orvlet.
//
// Enabled with ORVLET_TEST_TRAINING_RUNNER_IMAGE=<image> (for example orvlet-training-runner:1).
// DOCKER_HOST selects the Docker daemon (for example Colima's socket). stop() removes everything.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { writeRunnerEnvironments, type RunnerEnvironment } from "../../packages/shared/src/node/runner-environments/index.ts";

const exec = promisify(execFile);

export const trainingRunnerImage = process.env.ORVLET_TEST_TRAINING_RUNNER_IMAGE?.trim() || undefined;
export const RUNNER_PYTHON = "/opt/orvlet-py/bin/python";

export interface TrainingRunner {
  readonly name: string;
  readonly port: number;
  /** An isolated HOME for this Mac's side (ssh and the runner environments file use it). */
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
  readonly sshConfig: string;
  readonly environment: RunnerEnvironment;
  shell(script: string, user?: string): Promise<{ code: number; stdout: string; stderr: string }>;
  /** Copies a local file or folder into the container (owned by `runner`). */
  copyIn(localPath: string, containerPath: string): Promise<void>;
  /** Rewrites the environments file (for identity-change tests). */
  writeEnvironments(environments: readonly RunnerEnvironment[]): Promise<void>;
  restart(): Promise<void>;
  stop(): Promise<void>;
}

async function docker(args: readonly string[], timeoutMs = 300_000): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await exec("docker", [...args], { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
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

const BOOT = [
  "set -e",
  "install -d -m 700 -o runner -g runner /home/runner/.ssh",
  "printf '%s\\n' \"$ORVLET_TEST_AUTHORIZED_KEY\" > /home/runner/.ssh/authorized_keys",
  "chown runner:runner /home/runner/.ssh/authorized_keys && chmod 600 /home/runner/.ssh/authorized_keys",
  "[ -f /etc/ssh/ssh_host_ed25519_key ] || ssh-keygen -A >/dev/null",
  "mkdir -p /run/sshd",
  "exec /usr/sbin/sshd -D -e",
].join("\n");

async function waitForSsh(name: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const probe = await docker(["exec", name, "sh", "-c", "pgrep -x sshd >/dev/null"]);
    if (probe.code === 0) return;
    if (Date.now() > deadline) throw new Error(`The runner container did not start sshd: ${probe.stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

export async function startTrainingRunner(options: {
  image: string;
  environmentName?: string;
  directory?: string;
  memory?: string;
  /** Read-only bind mounts (`host path` -> `container path`), for a base model the runner already has. */
  readOnlyMounts?: ReadonlyArray<{ host: string; container: string }>;
}): Promise<TrainingRunner> {
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-training-runner-"));
  const name = `orvlet-test-training-runner-${randomBytes(4).toString("hex")}`;
  const port = await freeLoopbackPort();
  const clientKey = join(scratch, "client_key");
  await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "orvlet-training-runner-test", "-f", clientKey]);
  const publicKey = (await readFile(`${clientKey}.pub`, "utf8")).trim();
  let created = false;
  try {
    await mustDocker([
      "create", "--name", name, "--hostname", name, "-p", `127.0.0.1:${port}:22`,
      ...(options.memory ? ["--memory", options.memory] : []),
      ...(options.readOnlyMounts ?? []).flatMap((mount) => ["-v", `${mount.host}:${mount.container}:ro`]),
      "-e", `ORVLET_TEST_AUTHORIZED_KEY=${publicKey}`,
      options.image, "bash", "-c", BOOT,
    ]);
    created = true;
    await mustDocker(["start", name]);
    await waitForSsh(name);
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
    const home = join(scratch, "home");
    await mkdir(join(home, ".orvlet", "cli"), { recursive: true, mode: 0o700 });
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, LANG: "C", TMPDIR: process.env.TMPDIR };
    const environment: RunnerEnvironment = {
      name: options.environmentName ?? "trainer",
      host: "runner",
      sshConfigFile: sshConfig,
      directory: options.directory ?? "~/orvlet-training",
      env: { ORVLET_TRAIN_PYTHON: RUNNER_PYTHON },
      description: "Disposable training runner container",
    };
    const environmentsFile = join(home, ".orvlet", "cli", "runner-environments.json");
    await writeRunnerEnvironments(environmentsFile, [environment]);
    await mustDocker(["exec", "-u", "runner", name, "mkdir", "-p", "/home/runner/orvlet-training"]);
    const shell = (script: string, user = "runner") => docker(["exec", "-u", user, name, "bash", "-c", script]);
    return {
      name,
      port,
      home,
      env,
      sshConfig,
      environment,
      shell,
      copyIn: async (localPath, containerPath) => {
        await mustDocker(["cp", localPath, `${name}:${containerPath}`], 600_000);
        await mustDocker(["exec", name, "chown", "-R", "runner:runner", containerPath]);
      },
      writeEnvironments: (environments) => writeRunnerEnvironments(environmentsFile, environments),
      restart: async () => {
        await mustDocker(["restart", "-t", "0", name]);
        await waitForSsh(name);
      },
      stop: async () => {
        await docker(["rm", "-f", name]);
        await rm(scratch, { recursive: true, force: true });
      },
    };
  } catch (error) {
    if (created) await docker(["rm", "-f", name]);
    await rm(scratch, { recursive: true, force: true });
    throw error;
  }
}
