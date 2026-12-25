// Run against an already-installed local image with:
// ORVLET_TEST_DOCKER=1 ORVLET_TEST_DOCKER_IMAGE=my-preinstalled-linux-image pnpm exec tsx --test tests/docker-remote-terminal-v153-row-234.test.ts
// The test uses --pull=never and --network=none, creates one disposable container, and follows the
// production createRemoteBackend(kind=docker) -> connectRemote -> remote ITerminalService path.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { resolveDockerCommand } from "../packages/server/src/remote/docker-detect.ts";
import type { RemoteConnection } from "../packages/server/src/remote/connect.ts";

// The remote release is keyed by the current release identity, read from the root manifest.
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
  const { stdout } = await exec(resolveDockerCommand(), args, {
    encoding: "utf8",
    maxBuffer: 1024 * 1024,
  });
  return stdout;
}

async function waitForOutput(read: () => string, marker: string): Promise<string> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const output = read();
    if (output.includes(marker)) return output;
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  throw new Error(
    `Timed out waiting for the remote terminal marker ${marker}; output: ${read().slice(-2000)}`,
  );
}

test(
  "connect to a real Docker remote workspace and run and resize its terminal",
  { skip: process.env.ORVLET_TEST_DOCKER !== "1", timeout: 300_000 },
  async () => {
    const image = process.env.ORVLET_TEST_DOCKER_IMAGE?.trim();
    assert.ok(
      image,
      "Set ORVLET_TEST_DOCKER_IMAGE to an image already present on this machine",
    );
    assert.ok(existsSync(RELEASE_DIR), `Build the local remote asset release first: ${RELEASE_DIR}`);

    // Inspect before `run`; --pull=never also makes the no-download boundary explicit.
    const imageId = await docker(["image", "inspect", image, "--format", "{{.Id}}"]);
    assert.ok(imageId.trim(), `Docker image ${image} is not available locally`);

    const container = `orvlet-v153-row234-${process.pid}-${randomUUID().slice(0, 8)}`;
    let connection: RemoteConnection | undefined;
    try {
      await docker([
        "run",
        "--detach",
        "--rm",
        "--pull=never",
        "--network=none",
        "--name",
        container,
        "--entrypoint",
        "sh",
        image,
        "-lc",
        "while :; do sleep 1; done",
      ]);
      const backend = await createRemoteBackend({ kind: "docker", container });
      connection = await connectRemote(backend, {
        localAssetReleaseDir: RELEASE_DIR,
        clientId: "docker-terminal-v153-row-234",
      });

      const terminalService = connection.services.terminalService;
      const shell = await terminalService.create({ cols: 80, rows: 24, cwd: "/tmp" });
      let output = "";
      const subscription = terminalService.onDynamicData(shell.id)((chunk) => {
        output += chunk;
      });
      try {
        // The PTY echoes each typed command line, so the marker is printed from two arguments: the
        // echo shows them apart and only the shell's output contains the joined marker.
        const printMarker = (prefix: string) => {
          const nonce = randomUUID().replaceAll("-", "");
          return { marker: `${prefix}${nonce}`, command: `printf '%s%s\\n' ${prefix} ${nonce}` };
        };
        const first = printMarker("ORVLET_DOCKER_TERMINAL_");
        await terminalService.write({ id: shell.id, data: `${first.command}\n` });
        const firstOutput = await waitForOutput(() => output, first.marker);
        assert.ok(firstOutput.includes(first.marker), "the shell command output reached the caller");

        await terminalService.resize({ id: shell.id, cols: 100, rows: 40 });
        const resized = printMarker("ORVLET_DOCKER_RESIZED_");
        await terminalService.write({
          id: shell.id,
          data: `stty size; ${resized.command}\n`,
        });
        const resizedOutput = await waitForOutput(() => output, resized.marker);
        // The shell writes control sequences right before a command's output (shell-integration OSC
        // 133;C, bash's bracketed-paste CSI ?2004l) and a carriage return; strip the
        // sequences so `stty size` starts its line.
        const plainOutput = resizedOutput
          .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu, "")
          .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "");
        assert.match(
          plainOutput,
          /(?:^|\n)\r*40 100\r?\n/u,
          "the remote PTY received the requested dimensions",
        );
      } finally {
        subscription.dispose();
        await terminalService.dispose({ id: shell.id }).catch(() => undefined);
      }
    } finally {
      await connection?.disposeAndWait({ timeoutMs: 10_000 }).catch(() => undefined);
      await docker(["stop", "--time", "5", container]).catch(() => undefined);
    }
  },
);
