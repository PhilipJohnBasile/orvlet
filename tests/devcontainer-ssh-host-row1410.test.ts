// Row 1410 (specs/dev-containers.md): the SSH execution-host Dev Container path, for real — the
// official Dev Container CLI runs inside a real SSH session (unprivileged loopback sshd) against
// this Mac's Docker, through the production createRemoteBackend(kind=devcontainer, sshTarget) ->
// connectRemote -> remote ITerminalService path. The workspace uses a Dockerfile build, remoteEnv
// and postCreateCommand (beyond a plain image config), and the connection is disposed and
// reconnected to prove the same container is reused. The "SSH host" is this Mac over real SSH; it
// proves the SSH-host routing and CLI-on-host execution, not a second physical machine.
// Opt-in; needs the official CLI, a running Docker daemon and the local remote asset release:
// ORVLET_TEST_DEVCONTAINER_SSH=1 ORVLET_TEST_DEVCONTAINER_CLI_BIN=/path/to/cli/bin \
//   ORVLET_TEST_DOCKER_HOST=unix://$HOME/.colima/default/docker.sock \
//   pnpm exec tsx --test tests/devcontainer-ssh-host-row1410.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { RemoteConnection } from "../packages/server/src/remote/connect.ts";
import { startTestSshd, sshdAvailable, type TestSshd } from "./support/unprivilegedSshd.ts";

const RELEASE_VERSION = (
  await import("../scripts/release-version.mjs")
).resolveReleaseIdentity(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))).appVersion as string;
(globalThis as { __ORVLET_VERSION__?: string }).__ORVLET_VERSION__ = RELEASE_VERSION;
const { createRemoteBackend } = await import("../packages/server/src/remote/create-backend.ts");
const { connectRemote } = await import("../packages/server/src/remote/connect.ts");
const { SshKnownHosts } = await import("../packages/shared/src/node.ts");
const exec = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "..");
const RELEASE_DIR = join(REPO_ROOT, "packages", "desktop", "remote-assets", "releases", RELEASE_VERSION);
const CLI_BIN = process.env.ORVLET_TEST_DEVCONTAINER_CLI_BIN?.trim() || "/tmp/devcli2/node_modules/.bin";
const DOCKER_HOST = process.env.ORVLET_TEST_DOCKER_HOST?.trim() || `unix://${join(homedir(), ".colima", "default", "docker.sock")}`;
const enabled =
  process.env.ORVLET_TEST_DEVCONTAINER_SSH === "1" &&
  sshdAvailable &&
  process.platform === "darwin" &&
  existsSync(RELEASE_DIR) &&
  existsSync(join(CLI_BIN, "devcontainer"));
const skip = enabled ? false : "set ORVLET_TEST_DEVCONTAINER_SSH=1 on macOS with sshd, the Dev Container CLI and the remote asset release";

async function docker(args: string[]): Promise<string> {
  const { stdout } = await exec("docker", args, {
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
    env: { ...process.env, DOCKER_HOST },
  });
  return stdout;
}

async function waitForOutput(read: () => string, marker: string, what: string): Promise<string> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const output = read();
    if (output.includes(marker)) return output;
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  throw new Error(`Timed out waiting for ${what} (${marker}); output: ${read().slice(-2000)}`);
}

/**
 * Orvlet starts the container with its own `orvlet.devcontainer-profile` id label, which replaces
 * the CLI's default folder labels (specs/dev-containers.md), so the workspace's container is the
 * Orvlet-labelled one that bind-mounts this workspace folder.
 */
async function containerIdsForWorkspace(workspace: string, all = false): Promise<string[]> {
  const ids = (await docker(["ps", ...(all ? ["-a"] : []), "-q", "--filter", "label=orvlet.devcontainer-profile"]))
    .split("\n").map((line) => line.trim()).filter(Boolean);
  const matches: string[] = [];
  for (const id of ids) {
    const sources = await docker(["inspect", id, "--format", "{{range .Mounts}}{{.Source}}\n{{end}}"]);
    if (sources.split("\n").some((source) => source.trim() === workspace)) matches.push(id);
  }
  return matches;
}

async function containerIdForWorkspace(workspace: string): Promise<string> {
  return (await containerIdsForWorkspace(workspace))[0] ?? "";
}

test(
  "Dev Container on an SSH execution host: build config, remoteEnv, postCreate, reconnect reuses the container",
  { skip, timeout: 900_000 },
  async () => {
    const imageId = await docker(["image", "inspect", "ubuntu:24.04", "--format", "{{.Id}}"]);
    assert.ok(imageId.trim(), "Docker image ubuntu:24.04 is not available locally");

    // Under $HOME so the Colima VM's default mount covers the bind-mounted workspace.
    const workspace = await mkdtemp(join(homedir(), ".orvlet-devcontainer-ssh-row1410-"));
    const remoteHome = `${workspace}-remote-home`;
    let sshd: TestSshd | undefined;
    const connections: RemoteConnection[] = [];
    try {
      await mkdir(join(workspace, ".devcontainer"));
      await writeFile(
        join(workspace, ".devcontainer", "Dockerfile"),
        // Node.js 26 links libatomic.so.1, which plain ubuntu:24.04 lacks (specs/ssh-remote-workspaces.md,
        // "Host requirements"); a project image must provide it, so this one installs it.
        "FROM ubuntu:24.04\n" +
          "RUN apt-get update && apt-get install -y --no-install-recommends libatomic1 && rm -rf /var/lib/apt/lists/*\n" +
          "RUN echo built-by-row1410 > /opt/row1410-built\n",
      );
      await writeFile(
        join(workspace, ".devcontainer", "devcontainer.json"),
        JSON.stringify({
          name: "orvlet-row1410-ssh-test",
          build: { dockerfile: "Dockerfile" },
          remoteEnv: { ORVLET_ROW1410_FLAG: "ssh-host-ok" },
          postCreateCommand: "echo post-create-ran > /tmp/row1410-postcreate",
        }),
      );
      await writeFile(join(workspace, "hello.txt"), "from the host workspace\n");

      sshd = await startTestSshd();
      // The SSH session must find the Dev Container CLI, docker and node, and reach Colima's socket.
      // zsh reads $ZDOTDIR/.zshenv (the scratch HOME) for every invocation, including `ssh host cmd`.
      // The session's HOME moves under this user's home: the backend binds the profile folder from
      // $HOME/.orvlet/devcontainers, and Colima's VM only shares the user's home with Docker.
      await mkdir(remoteHome);
      await writeFile(
        join(sshd.home, ".zshenv"),
        [
          `export HOME=${JSON.stringify(remoteHome)}`,
          `export PATH=${JSON.stringify(`${CLI_BIN}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`)}`,
          `export DOCKER_HOST=${JSON.stringify(DOCKER_HOST)}`,
          "",
        ].join("\n"),
      );
      const fingerprint = await sshd.fingerprint();
      const knownHosts = new SshKnownHosts({
        orvletStorePath: join(sshd.dir, "orvlet-known_hosts"),
        readOnlyFiles: [],
      });
      const target = {
        kind: "devcontainer",
        workspaceFolder: workspace,
        sshTarget: {
          kind: "ssh",
          host: "127.0.0.1",
          port: sshd.port,
          username: userInfo().username,
          privateKeyPath: sshd.clientKey,
          confirmedHostKeys: [{ host: "127.0.0.1", port: sshd.port, fingerprint }],
        },
      } as Parameters<typeof createRemoteBackend>[0];

      const connectOnce = async (clientId: string): Promise<RemoteConnection> => {
        const backend = await createRemoteBackend(structuredClone(target), { hostKeys: { knownHosts } });
        const connection = await connectRemote(backend, { localAssetReleaseDir: RELEASE_DIR, clientId });
        connections.push(connection);
        return connection;
      };

      const runTerminalChecks = async (connection: RemoteConnection, round: string): Promise<void> => {
        const terminalService = connection.services.terminalService;
        const shell = await terminalService.create({ cols: 80, rows: 24 });
        let output = "";
        const subscription = terminalService.onDynamicData(shell.id)((chunk) => {
          output += chunk;
        });
        try {
          const nonce = randomUUID().replaceAll("-", "");
          const marker = `ORVLET_DC_SSH_${nonce}`;
          await terminalService.write({
            id: shell.id,
            data:
              `printf '%s%s\\n' ORVLET_DC_SSH_ ${nonce}; ` +
              "find /workspaces -name hello.txt -exec cat {} +; " +
              'printenv ORVLET_ROW1410_FLAG; cat /opt/row1410-built; cat /tmp/row1410-postcreate\n',
          });
          await waitForOutput(() => output, marker, `${round} terminal marker`);
          await waitForOutput(() => output, "from the host workspace", `${round} mounted workspace`);
          await waitForOutput(() => output, "ssh-host-ok", `${round} remoteEnv`);
          await waitForOutput(() => output, "built-by-row1410", `${round} Dockerfile build`);
          await waitForOutput(() => output, "post-create-ran", `${round} postCreateCommand`);
        } finally {
          subscription.dispose();
          await terminalService.dispose({ id: shell.id }).catch(() => undefined);
        }
      };

      const first = await connectOnce("devcontainer-ssh-row1410-first");
      await runTerminalChecks(first, "first");
      const firstContainer = await containerIdForWorkspace(workspace);
      assert.ok(firstContainer, "the CLI started a container for the workspace");
      await first.disposeAndWait({ timeoutMs: 10_000 });

      const second = await connectOnce("devcontainer-ssh-row1410-reconnect");
      await runTerminalChecks(second, "reconnect");
      const secondContainer = await containerIdForWorkspace(workspace);
      assert.equal(secondContainer, firstContainer, "reconnect reuses the same container instead of recreating it");
      await second.disposeAndWait({ timeoutMs: 10_000 });
    } finally {
      for (const connection of connections) {
        await connection.disposeAndWait({ timeoutMs: 10_000 }).catch(() => undefined);
      }
      const ids = await containerIdsForWorkspace(workspace, true).catch(() => [] as string[]);
      const images = new Set<string>();
      for (const id of ids) {
        const image = await docker(["inspect", id, "--format", "{{.Image}}"]).catch(() => "");
        if (image.trim()) images.add(image.trim());
        await docker(["rm", "-f", id]).catch(() => undefined);
      }
      // The image the CLI built for this throwaway workspace; the build cache keeps its layers.
      for (const image of images) {
        if (image !== imageId.trim()) await docker(["image", "rm", "-f", image]).catch(() => undefined);
      }
      await sshd?.stop().catch(() => undefined);
      await rm(workspace, { recursive: true, force: true });
      await rm(remoteHome, { recursive: true, force: true });
    }
  },
);
