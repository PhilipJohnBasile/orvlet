import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  attachParentDeathWatchdog,
  PARENT_DEATH_WATCHDOG_FD,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "../packages/shared/src/parent-death-watchdog.ts";
import { withCommandParentDeathWatchdog } from "../apps/orvlet-cli/packages/adapters/src/exec/node-execution-adapter-run.ts";

const posix = process.platform !== "win32";
const watchdogModule = join(import.meta.dirname, "../packages/shared/src/parent-death-watchdog.ts");

function groupMembers(pgid: number): number[] {
  const out = execFileSync("ps", ["-axo", "pid=,pgid="], { encoding: "utf8" });
  return out
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([pid, group]) => group === pgid && Number.isInteger(pid))
    .map(([pid]) => pid!);
}

async function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return check();
}

/** Starts a parent process that spawns a watchdog-wrapped group and reports the group id. */
async function startParent(childScript: string): Promise<{ parent: ReturnType<typeof spawn>; pgid: number }> {
  const dir = mkdtempSync(join(tmpdir(), "orvlet-watchdog-"));
  const parentFile = join(dir, "parent.mts");
  writeFileSync(
    parentFile,
    `import { spawn } from "node:child_process";
import { attachParentDeathWatchdog, withParentDeathWatchdogStdio, wrapWithParentDeathWatchdog } from ${JSON.stringify(watchdogModule)};
const launch = wrapWithParentDeathWatchdog("/bin/sh", ["-c", ${JSON.stringify(childScript)}], { platform: process.platform, graceSeconds: 1 });
const child = spawn(launch.file, launch.args, { detached: true, stdio: withParentDeathWatchdogStdio(["ignore", "ignore", "ignore"]) });
attachParentDeathWatchdog(child);
process.stdout.write(String(child.pid) + "\\n");
setInterval(() => {}, 1000);
`,
  );
  const parent = spawn(process.execPath, ["--import", "tsx", parentFile], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const pgid = await new Promise<number>((resolve, reject) => {
    let text = "";
    parent.stdout!.on("data", (chunk: Buffer) => {
      text += chunk.toString();
      const line = text.split("\n")[0];
      if (text.includes("\n")) resolve(Number(line));
    });
    parent.once("exit", () => reject(new Error("parent exited early")));
  });
  return { parent, pgid };
}

test("wraps into a POSIX shell that execs the command and passes argv unchanged", () => {
  const wrapped = wrapWithParentDeathWatchdog("/usr/bin/env", ["a b", "$HOME"], { platform: "darwin" });
  assert.equal(wrapped.wrapped, true);
  assert.equal(wrapped.file, "/bin/sh");
  assert.equal(wrapped.args[0], "-c");
  assert.match(wrapped.args[1]!, /exec "\$@"$/);
  assert.deepEqual(wrapped.args.slice(3), ["/usr/bin/env", "a b", "$HOME"]);
});

test("stdio gains the watchdog pipe at fd 3", () => {
  assert.deepEqual(withParentDeathWatchdogStdio(["ignore", "pipe", "pipe"]), [
    "ignore",
    "pipe",
    "pipe",
    "pipe",
  ]);
  assert.equal(withParentDeathWatchdogStdio("inherit")[PARENT_DEATH_WATCHDOG_FD], "pipe");
  assert.equal(withParentDeathWatchdogStdio(undefined).length, 4);
});

test("exec adapter converts a shell spawn to an explicit argv before wrapping", () => {
  const launch = withCommandParentDeathWatchdog(
    { file: "echo", args: ["hi", "&&", "true"], shell: true },
    { detached: true, shell: true, stdio: ["ignore", 5, 5] },
    "linux",
  );
  assert.equal(launch.wrapped, true);
  assert.equal(launch.options.shell, false);
  assert.deepEqual(launch.args.slice(3), ["/bin/sh", "-c", "echo hi && true"]);
  assert.deepEqual(launch.options.stdio, ["ignore", 5, 5, "pipe"]);
  const notDetached = withCommandParentDeathWatchdog(
    { file: "ls", args: [], shell: false },
    { detached: false },
    "linux",
  );
  assert.equal(notDetached.wrapped, false);
});

test("a wrapped command runs with its own stdio and exit code", { skip: !posix }, async () => {
  const wrapped = wrapWithParentDeathWatchdog("/bin/sh", ["-c", "echo out; echo err >&2; exit 7"], {
    platform: process.platform,
  });
  const child = spawn(wrapped.file, [...wrapped.args], {
    detached: true,
    stdio: withParentDeathWatchdogStdio(["ignore", "pipe", "pipe"]) as ["ignore", "pipe", "pipe"],
  });
  attachParentDeathWatchdog(child);
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
  assert.equal(code, 7);
  assert.equal(stdout, "out\n");
  assert.equal(stderr, "err\n");
  assert.ok(await waitFor(() => groupMembers(child.pid!).length === 0, 8_000), "watcher left");
});

test(
  "SIGKILL of the parent ends the whole group, including a child that ignores SIGTERM",
  { skip: !posix, timeout: 20_000 },
  async () => {
    const { parent, pgid } = await startParent("trap '' TERM; sleep 300 & sleep 301; wait");
    assert.ok(await waitFor(() => groupMembers(pgid).length >= 3, 5_000), "group started");
    parent.kill("SIGKILL");
    assert.ok(
      await waitFor(() => groupMembers(pgid).length === 0, 8_000),
      `group ${pgid} still has ${groupMembers(pgid).join(",")}`,
    );
  },
);

test(
  "a child that exits normally leaves no watcher behind once the parent closes the pipe",
  { skip: !posix, timeout: 20_000 },
  async () => {
    const { parent, pgid } = await startParent("sleep 1");
    try {
      assert.ok(
        await waitFor(() => groupMembers(pgid).length === 0, 8_000),
        `group ${pgid} still has ${groupMembers(pgid).join(",")}`,
      );
    } finally {
      parent.kill("SIGKILL");
    }
  },
);
