// Real bubblewrap runs through the production execution adapter (Linux only).
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/sandbox/sandbox-linux-runtime-v153-row-558.test.ts
import assert from "node:assert/strict";
import { accessSync, constants, existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { basename, delimiter, join } from "node:path";
import { homedir, tmpdir } from "node:os";
import test, { after, before } from "node:test";
import type { NodeExecutionAdapter as NodeExecutionAdapterType } from "../../src/exec/node-execution-adapter.ts";

const bubblewrapAvailable = (process.env.PATH ?? "").split(delimiter).some((directory) => {
  const candidate = join(directory, "bwrap");
  try {
    accessSync(candidate, constants.X_OK);
    return existsSync(candidate);
  } catch {
    return false;
  }
});
const supported = process.platform === "linux" && bubblewrapAvailable;
const skip = supported ? false : "requires a Linux host with bubblewrap on PATH";

let base: string;
let workspace: string;
let adapter: NodeExecutionAdapterType;
let server: Server;
let serverUrl: string;
let deniedHomePath: string;

before(async () => {
  if (!supported) return;
  const { NodeExecutionAdapter } = await import("../../src/exec/node-execution-adapter.ts");
  base = await mkdtemp(join(tmpdir(), "orvlet-sbx-linux-v153-"));
  workspace = join(base, "workspace");
  deniedHomePath = join(homedir(), `.orvlet-sandbox-v153-row-558-${process.pid}-${Date.now()}`);
  await mkdir(workspace, { recursive: true });
  adapter = new NodeExecutionAdapter({ outputRootDir: join(base, "exec") });
  server = createServer((_request, response) => response.end("host-only"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  serverUrl = `http://127.0.0.1:${address.port}/`;
});

after(async () => {
  if (!supported) return;
  await adapter.close?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(deniedHomePath, { force: true });
  await rm(base, { recursive: true, force: true });
});

test(
  "Linux bubblewrap confines the production execution-adapter shell spawn",
  { skip },
  async () => {
    const workspaceWrite = await adapter.run({
      command: {
        mode: "shell",
        command:
          "printf 'workspace-ok\\n' > result.txt && cat result.txt && printf '%s' \"$ORVLET_COMMAND_SANDBOX\"",
        shellProfile: "posix-bash",
      },
      cwd: workspace,
      timeoutMs: 30_000,
      outputLimit: { maxInlineBytes: 10_000, maxBufferBytes: 10_000, persistOutput: "none" },
      sandbox: {
        enabled: true,
        enforcement: { mode: "workspace-write", network: "off", workspaceRoot: workspace },
      },
    });
    assert.equal(
      workspaceWrite.exitCode,
      0,
      `${workspaceWrite.stdout.text}\n${workspaceWrite.stderr.text}`,
    );
    assert.equal(workspaceWrite.stdout.text, "workspace-ok\nworkspace-write");
    assert.equal(await readFile(join(workspace, "result.txt"), "utf8"), "workspace-ok\n");

    const homeWrite = await adapter.run({
      command: {
        mode: "shell",
        command: `touch "$HOME/${basename(deniedHomePath)}"`,
        shellProfile: "posix-bash",
      },
      cwd: workspace,
      timeoutMs: 30_000,
      outputLimit: { maxInlineBytes: 10_000, maxBufferBytes: 10_000, persistOutput: "none" },
      sandbox: {
        enabled: true,
        enforcement: { mode: "workspace-write", network: "off", workspaceRoot: workspace },
      },
    });
    assert.notEqual(homeWrite.exitCode, 0, `${homeWrite.stdout.text}\n${homeWrite.stderr.text}`);
    assert.equal(existsSync(deniedHomePath), false);

    const networkAttempt = await adapter.run({
      command: {
        mode: "shell",
        command: `node -e 'fetch(${JSON.stringify(serverUrl)}, { signal: AbortSignal.timeout(1500) }).then(() => process.exit(0), () => process.exit(23))'`,
        shellProfile: "posix-bash",
      },
      cwd: workspace,
      timeoutMs: 10_000,
      outputLimit: { maxInlineBytes: 10_000, maxBufferBytes: 10_000, persistOutput: "none" },
      sandbox: {
        enabled: true,
        enforcement: { mode: "workspace-write", network: "off", workspaceRoot: workspace },
      },
    });
    assert.equal(
      networkAttempt.exitCode,
      23,
      `${networkAttempt.stdout.text}\n${networkAttempt.stderr.text}`,
    );
    assert.doesNotMatch(networkAttempt.stdout.text, /host-only/u);
  },
);
