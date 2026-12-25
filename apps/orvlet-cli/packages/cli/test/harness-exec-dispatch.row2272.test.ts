// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/harness-exec-dispatch.row2272.test.ts
// Row 2272 (specs/harness-install.md): the built CLI's real dispatch runs a harness command without
// the engine. Unlike harness-run.rows2270.test.ts (which calls runHarnessExec directly), this spawns
// the built bundle, so argv recognition, light-command routing and argument passthrough are exercised
// end to end. A fake verified Pi install stands in for the pinned download (row 2270's subject).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PI_PIN_VERSION } from "../src/harness-install.ts";
import { PI_PACKAGE_LOCK } from "../src/harness-pi-lock.ts";
import { runCli } from "./headless-harness.ts";

async function seededFakePi(dir: string): Promise<string> {
  const installDir = join(dir, ".orvlet", "agent-launchers", "harness-bin", "pi", PI_PIN_VERSION);
  const log = join(dir, "fake-harness.log");
  await mkdir(join(installDir, "node_modules", ".bin"), { recursive: true });
  const binary = join(installDir, "node_modules", ".bin", "pi");
  await writeFile(binary, `#!/bin/sh\n{ for a in "$@"; do printf 'ARG:%s\\n' "$a"; done; env | grep -E '^(PI_|XDG_|OPENCODE_|ORVLET_)' | sort | sed 's/^/ENV:/'; } > "${log}"\nexit 7\n`);
  await chmod(binary, 0o755);
  const lockSha256 = createHash("sha256").update(PI_PACKAGE_LOCK).digest("hex");
  await writeFile(join(installDir, ".verified.json"), `${JSON.stringify({ version: PI_PIN_VERSION, lockSha256 })}\n`);
  return log;
}

test("2272: built CLI dispatch runs `exec pi` and `launch exec pi` as harness commands, arguments unchanged, no engine", { timeout: 300_000 }, async () => {
  for (const prefix of [["exec", "pi"], ["launch", "exec", "pi"]] as const) {
    const dir = await mkdtemp(join(tmpdir(), "orvlet-exec-dispatch-"));
    try {
      const log = await seededFakePi(dir);
      const result = await runCli([...prefix, "install", "@scope/some-plugin", "--flag", "a b"], {
        env: { PATH: process.env.PATH, HOME: dir, ORVLET_DATA_BASE_DIR: dir },
        cwd: dir,
      });
      assert.equal(result.code, 7, `${prefix.join(" ")}: the harness exit code passes through (stderr: ${result.stderr})`);
      const lines = (await readFile(log, "utf8")).split("\n");
      assert.deepEqual(
        lines.filter((line) => line.startsWith("ARG:")),
        ["ARG:install", "ARG:@scope/some-plugin", "ARG:--flag", "ARG:a b"],
        `${prefix.join(" ")}: arguments reach the harness unchanged, dash flags included`,
      );
      assert.match(lines.join("\n"), /ENV:PI_CODING_AGENT_DIR=.*harnesses\/pi\/config/u);
      assert.doesNotMatch(lines.join("\n"), /OPENCODE_CONFIG_CONTENT|ORVLET_PI_API_KEY/u);
      assert.ok((await stat(join(dir, ".orvlet", "agent-launchers", "harnesses", "pi", "config"))).isDirectory());
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});
