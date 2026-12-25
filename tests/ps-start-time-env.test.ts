// Process start-time readers use one fixed `ps` environment (PATH, LC_ALL, LANG, TZ), so the same
// process reads back the same start time whatever the caller's TZ or locale.
// Run with: pnpm exec tsx --test tests/ps-start-time-env.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { PS_START_TIME_ENV, parsePsStartTimeUtc } from "../packages/shared/src/process-start.ts";

const run = promisify(execFile);
const root = resolve(import.meta.dirname, "..");

const CALLER_ENVS: ReadonlyArray<Record<string, string>> = [
  { TZ: "UTC", LC_ALL: "C" },
  { TZ: "America/Los_Angeles", LC_ALL: "en_US.UTF-8" },
  { TZ: "Asia/Kolkata", LC_ALL: "de_DE.UTF-8" },
  { TZ: "Pacific/Chatham", LC_ALL: "fr_FR.UTF-8" },
];

// Each child reads its parent's start time through every reader, under its own TZ and LC_ALL.
const CHILD_SCRIPT = `
import { probeWorkspaceHookProcessStartTime } from ${JSON.stringify(resolve(root, "apps/orvlet-cli/packages/adapters/src/storage/workspace-hook-trust-support.ts"))};
import { listProcessesForTest } from ${JSON.stringify(resolve(root, "packages/shared/src/agent-keeper/process-group.ts"))};
import { processIdentityForTest } from ${JSON.stringify(resolve(root, "packages/shared/src/agent-keeper/control.ts"))};
import { readProcessStart } from ${JSON.stringify(resolve(root, "apps/orvlet-cli/packages/bootstrap/src/app/session-driver-identity.ts"))};
const pid = process.ppid;
const entry = (await listProcessesForTest()).find((item) => item.pid === pid);
process.stdout.write(JSON.stringify({
  hookTrust: await probeWorkspaceHookProcessStartTime(pid, () => 0),
  group: entry?.startMs ?? null,
  identity: (await processIdentityForTest(pid)) ?? null,
  driver: await readProcessStart(pid, "darwin"),
}));
`;

test("parsePsStartTimeUtc reads fixed-environment lstart as UTC", () => {
  assert.equal(parsePsStartTimeUtc("Tue Oct  6 12:34:56 2026\n"), Date.UTC(2026, 9, 6, 12, 34, 56));
  assert.equal(parsePsStartTimeUtc("   "), null);
  assert.equal(parsePsStartTimeUtc("not a date"), null);
  assert.deepEqual({ ...PS_START_TIME_ENV }, { PATH: "/bin:/usr/bin", LC_ALL: "C", LANG: "C", TZ: "UTC0" });
});

test("every ps start-time reader agrees across caller TZ and LC_ALL", { skip: process.platform !== "darwin" }, async () => {
  const results: string[] = [];
  for (const callerEnv of CALLER_ENVS) {
    const { stdout } = await run(process.execPath, ["--import", "tsx", "--input-type=module", "-e", CHILD_SCRIPT], {
      cwd: root,
      env: { ...process.env, ...callerEnv, LANG: callerEnv.LC_ALL },
      timeout: 30_000,
    });
    const parsed = JSON.parse(stdout) as { hookTrust: number | null; group: number | null; identity: string | null; driver: string | null };
    assert.ok(parsed.hookTrust !== null && parsed.group !== null && parsed.identity && parsed.driver, `readers failed under ${JSON.stringify(callerEnv)}`);
    assert.equal(parsed.hookTrust, parsed.group);
    // Start time is real wall-clock time: within a day of now and not in the future.
    assert.ok(parsed.hookTrust! <= Date.now() && Date.now() - parsed.hookTrust! < 86_400_000);
    results.push(JSON.stringify(parsed));
  }
  assert.equal(new Set(results).size, 1, results.join("\n"));
});
