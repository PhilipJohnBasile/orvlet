// Row 1410 (specs/dev-containers.md): a real local Dev Container run — the official Dev Container
// CLI starts the disposable project's container through the production createRemoteBackend(
// kind=devcontainer) -> connectRemote -> remote ITerminalService path, on this Mac's Docker.
// Opt-in; needs the official CLI on PATH, a running Docker daemon (DOCKER_HOST respected), the
// image already pulled, and the local remote asset release built:
// ORVLET_TEST_DEVCONTAINER=1 ORVLET_TEST_DOCKER_IMAGE=ubuntu:24.04 \
//   PATH=/path/to/devcontainer-cli:$PATH DOCKER_HOST=unix://$HOME/.colima/default/docker.sock \
//   pnpm exec tsx --test tests/devcontainer-real-row1410.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { RemoteConnection } from "../packages/server/src/remote/connect.ts";

const RELEASE_VERSION = (
  await import("../scripts/release-version.mjs")
).resolveReleaseIdentity(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))).appVersion as string;
(globalThis as { __ORVLET_VERSION__?: string }).__ORVLET_VERSION__ = RELEASE_VERSION;
const { createRemoteBackend } = await import("../packages/server/src/remote/create-backend.ts");
const { connectRemote } = await import("../packages/server/src/remote/connect.ts");
const exec = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "..");
const RELEASE_DIR = join(REPO_ROOT, "packages", "desktop", "remote-assets", "releases", RELEASE_VERSION);

async function docker(args: string[]): Promise<string> {
  const { stdout } = await exec("docker", args, { encoding: "utf8", maxBuffer: 1024 * 1024 });
  return stdout;
}

async function waitForOutput(read: () => string, marker: string): Promise<string> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const output = read();
    if (output.includes(marker)) return output;
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  throw new Error(`Timed out waiting for the remote terminal marker ${marker}; output: ${read().slice(-2000)}`);
}

test(
  "start a real local Dev Container and run its remote terminal",
  { skip: process.env.ORVLET_TEST_DEVCONTAINER !== "1", timeout: 600_000 },
  async () => {
    const image = process.env.ORVLET_TEST_DOCKER_IMAGE?.trim() || "ubuntu:24.04";
    assert.ok(existsSync(RELEASE_DIR), `Build the local remote asset release first: ${RELEASE_DIR}`);
    const imageId = await docker(["image", "inspect", image, "--format", "{{.Id}}"]);
    assert.ok(imageId.trim(), `Docker image ${image} is not available locally`);

    // Under $HOME so the Colima VM's default mount covers the bind-mounted workspace.
    const workspace = await mkdtemp(join(homedir(), ".orvlet-devcontainer-row1410-"));
    let connection: RemoteConnection | undefined;
    try {
      await mkdir(join(workspace, ".devcontainer"));
      await writeFile(
        join(workspace, ".devcontainer", "devcontainer.json"),
        JSON.stringify({ name: "orvlet-row1410-test", image }),
      );
      await writeFile(join(workspace, "hello.txt"), "from the host workspace\n");

      const backend = await createRemoteBackend({ kind: "devcontainer", workspaceFolder: workspace });
      connection = await connectRemote(backend, {
        localAssetReleaseDir: RELEASE_DIR,
        clientId: "devcontainer-real-row-1410",
      });

      const terminalService = connection.services.terminalService;
      const shell = await terminalService.create({ cols: 80, rows: 24 });
      let output = "";
      const subscription = terminalService.onDynamicData(shell.id)((chunk) => {
        output += chunk;
      });
      try {
        const nonce = randomUUID().replaceAll("-", "");
        const marker = `ORVLET_DEVCONTAINER_${nonce}`;
        // Print the marker from two arguments (PTY echo shows them apart), and prove the shell
        // runs inside the container by reading the workspace file the host wrote.
        await terminalService.write({
          id: shell.id,
          data: `printf '%s%s\\n' ORVLET_DEVCONTAINER_ ${nonce}; find /workspaces -name hello.txt -exec cat {} +; hostname\n`,
        });
        const seen = await waitForOutput(() => output, marker);
        assert.ok(seen.includes(marker), "the shell command output reached the caller");
        const full = await waitForOutput(() => output, "from the host workspace");
        assert.ok(full.includes("from the host workspace"), "the container shell sees the mounted workspace");
      } finally {
        subscription.dispose();
        await terminalService.dispose({ id: shell.id }).catch(() => undefined);
      }
    } finally {
      await connection?.disposeAndWait({ timeoutMs: 10_000 }).catch(() => undefined);
      const ids = await docker(["ps", "-aq", "--filter", `label=devcontainer.local_folder=${workspace}`]).catch(() => "");
      for (const id of ids.split("\n").map((line) => line.trim()).filter(Boolean)) {
        await docker(["rm", "-f", id]).catch(() => undefined);
      }
      await rm(workspace, { recursive: true, force: true });
    }
  },
);
