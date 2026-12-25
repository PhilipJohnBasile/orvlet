// Row 413: a command that asks for OS sandbox enforcement is refused, never run unconfined, when
// the platform cannot enforce it (specs/command-sandbox.md, "Enforcement"). Platform independent:
// the unavailable case is forced with the adapter's `commandSandbox.enforcement: "none"` option, so
// this runs on any host, while the Seatbelt and bubblewrap containment runs live in
// sandbox-macos.test.ts and sandbox-linux-runtime-v153-row-558.test.ts.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/sandbox/sandbox-refusal-row-413.test.ts
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import type { ExecutionRequest } from "@orvlet/contracts";
import { NodeExecutionAdapter } from "../../src/exec/node-execution-adapter.ts";

let base: string;
let ws: string;
let adapter: NodeExecutionAdapter;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "orvlet-sbx-refuse-row413-"));
  ws = join(base, "ws");
  await mkdir(ws, { recursive: true });
  adapter = new NodeExecutionAdapter({
    outputRootDir: join(base, "exec"),
    // The platform cannot enforce any sandbox: the request must be refused, not run.
    commandSandbox: { enforcement: "none", settingsPath: join(base, "command-sandbox.json"), homeDir: base, tmpDir: base },
  });
});

after(async () => {
  await adapter.close?.();
  await rm(base, { recursive: true, force: true });
});

function request(marker: string, sandboxed: boolean): ExecutionRequest {
  return {
    command: { mode: "shell", command: `touch '${marker}'`, shellProfile: "posix-bash" },
    cwd: ws,
    timeoutMs: 30_000,
    outputLimit: { maxInlineBytes: 30_000, maxBufferBytes: 30_000, persistOutput: "on_truncate" },
    ...(sandboxed
      ? {
          sandbox: {
            enabled: true,
            enforcement: { mode: "workspace-write", network: "off", workspaceRoot: ws },
          },
        }
      : {}),
  };
}

test("a sandbox-requested command is refused and not run when enforcement is unavailable", async () => {
  const marker = join(ws, "refused-marker.txt");
  // The refusal reaches the caller as a failed execution result, not as a completed command.
  const result = await adapter.run(request(marker, true));
  assert.notEqual(result.status, "completed", JSON.stringify(result.status));
  assert.match(
    `${result.error?.message ?? ""}\n${result.stderr.text}`,
    /not available on this system; the command was not run/u,
  );
  assert.equal(existsSync(marker), false, "the refused command must not have executed");
});

test("the same command without a sandbox request still runs as before (full access)", async () => {
  const marker = join(ws, "unsandboxed-marker.txt");
  const result = await adapter.run(request(marker, false));
  assert.equal(result.exitCode, 0);
  assert.equal(existsSync(marker), true, "without a sandbox request the command runs unconfined, as before");
});
