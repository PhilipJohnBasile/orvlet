// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/interactive-terminal.test.ts
// Uses the real node-pty (specs/interactive-terminals.md). POSIX only.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { NodeExecutionAdapter } from "../src/exec/node-execution-adapter.ts";
import { TerminalTextCleaner, cleanTerminalText } from "../src/exec/terminal-text.ts";

const execFileAsync = promisify(execFile);
const skip = process.platform === "win32" ? "POSIX only" : false;

interface Harness {
  root: string;
  adapter: NodeExecutionAdapter;
  start(command: string, wait?: { waitFor?: string; timeoutMs?: number }): ReturnType<NodeExecutionAdapter["startTerminal"]>;
  cleanup(): Promise<void>;
}

const SESSION = "session-terminal-test";

async function harness(seams: NodeExecutionAdapter["terminalTestSeams"] = {}): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-terminal-"));
  const adapter = new NodeExecutionAdapter({
    outputRootDir: join(root, "exec"),
    commandSandbox: { settingsPath: join(root, "command-sandbox.json") },
  });
  adapter.terminalTestSeams = seams;
  return {
    root,
    adapter,
    start: (command, wait = {}) =>
      adapter.startTerminal(
        {
          command,
          cwd: root,
          cols: 100,
          rows: 30,
          trace: { traceId: "t", spanId: "s", sessionId: SESSION, attributes: { toolCallId: "call" } } as never,
        },
        { timeoutMs: wait.timeoutMs ?? 5000, ...(wait.waitFor ? { waitFor: wait.waitFor } : {}) },
      ),
    cleanup: async () => {
      await adapter.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function processAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function groupAlive(pgid: number): Promise<boolean> {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return predicate();
}

test("cleaner removes escape sequences, carriage returns and split sequences", () => {
  assert.equal(cleanTerminalText("\u001b[1;32mok\u001b[0m\r\nnext\u001b]0;title\u0007!"), "ok\nnext!");
  const cleaner = new TerminalTextCleaner();
  assert.equal(cleaner.push("a\u001b[3"), "a");
  assert.equal(cleaner.push("1mb\r"), "b");
  assert.equal(cleaner.push("\nc"), "\nc");
  assert.equal(cleanTerminalText("abc\b\bX"), "aX");
});

test("answers a prompt, waits for a pattern and reports the exit", { skip }, async () => {
  const h = await harness();
  try {
    const started = await h.start(`printf 'Your name? '; read name; echo "hello $name"; sleep 0.2`, {
      waitFor: "name\\? $",
    });
    assert.equal(started.status, "running");
    assert.equal(started.matched, true);
    assert.match(started.output, /Your name\? $/u);
    const reply = await h.adapter.writeTerminal(started.terminalId, SESSION, "Ada\r", {
      waitFor: "hello Ada",
      timeoutMs: 5000,
    });
    assert.equal(reply.matched, true);
    assert.match(reply.output, /hello Ada/u);
    const end = await h.adapter.readTerminal(started.terminalId, SESSION, { timeoutMs: 5000, waitFor: "never-printed" });
    assert.equal(end.status, "exited");
    assert.equal(end.exitCode, 0);
    const snapshot = await h.adapter.waitForBackgroundTask(started.terminalId);
    assert.equal(snapshot?.status, "completed");
    assert.equal(snapshot?.interactiveExitReported, true);
    const log = await readFile(started.outputPath!, "utf8");
    assert.match(log, /hello Ada/u);
    const tail = await h.adapter.readBackgroundBashOutput(started.terminalId, SESSION);
    assert.equal(tail.kind, "output");
  } finally {
    await h.cleanup();
  }
});

test("drives a Python REPL", { skip }, async () => {
  const h = await harness();
  try {
    const started = await h.start("python3 -q -i", { waitFor: ">>> $", timeoutMs: 10000 });
    assert.equal(started.matched, true, started.output);
    const result = await h.adapter.writeTerminal(started.terminalId, SESSION, "print(6 * 7)\r", {
      waitFor: "42\\n>>> $",
      timeoutMs: 5000,
    });
    assert.equal(result.matched, true, result.output);
    const closed = await h.adapter.closeTerminal(started.terminalId, SESSION);
    assert.equal(closed.status, "stopped");
  } finally {
    await h.cleanup();
  }
});

test("quiet-period wait, timeout without a match, and the terminal limit", { skip }, async () => {
  const h = await harness({ maxTerminalsPerSession: 1 });
  try {
    const started = await h.start("echo ready; sleep 30", { timeoutMs: 5000 });
    assert.match(started.output, /ready/u);
    assert.equal(started.timedOut, false);
    const waited = Date.now();
    const none = await h.adapter.readTerminal(started.terminalId, SESSION, { waitFor: "nothing", timeoutMs: 300 });
    assert.equal(none.matched, false);
    assert.equal(none.timedOut, true);
    assert.ok(Date.now() - waited >= 250);
    await assert.rejects(h.start("echo second"), /At most 1 terminals/u);
    await assert.rejects(
      h.adapter.readTerminal(started.terminalId, "another-session", { timeoutMs: 10 }),
      /was not found/u,
    );
  } finally {
    await h.cleanup();
  }
});

test("caps unread output and the per-result tail", { skip }, async () => {
  const h = await harness({ limits: { unreadBufferBytes: 4096, resultMaxBytes: 1024, logMaxBytes: 2048 } });
  try {
    const started = await h.start("i=0; while [ $i -lt 400 ]; do echo line-$i-xxxxxxxxxxxxxxxxxx; i=$((i+1)); done; sleep 5", {
      waitFor: "line-399",
    });
    assert.ok(Buffer.byteLength(started.output) <= 1024);
    assert.ok(started.omittedBytes > 0 || started.droppedBytes > 0);
    assert.match(started.output, /line-399/u);
    await h.adapter.closeTerminal(started.terminalId, SESSION);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const log = await readFile(started.outputPath!, "utf8");
    assert.ok(Buffer.byteLength(log) < 2300, `log is ${Buffer.byteLength(log)} bytes`);
    assert.match(log, /Log stopped at 2048 bytes/u);
  } finally {
    await h.cleanup();
  }
});

test("cancel and close() stop the whole process group, including a child that ignores SIGTERM", { skip }, async () => {
  const h = await harness();
  try {
    const script = join(h.root, "stubborn.sh");
    await writeFile(script, "trap '' TERM HUP\n(trap '' TERM HUP; sleep 60) &\necho started\nwait\n");
    const first = await h.start(`sh ${script}`, { waitFor: "started" });
    const pid = first.pid!;
    assert.ok(await groupAlive(pid));
    await h.adapter.cancelBackgroundTask(first.terminalId);
    assert.ok(await waitUntil(async () => !(await groupAlive(pid)), 8000), "group still alive after cancel");
    const snapshot = await h.adapter.waitForBackgroundTask(first.terminalId);
    assert.equal(snapshot?.status, "cancelled");

    const second = await h.start(`sh ${script}`, { waitFor: "started" });
    const secondPid = second.pid!;
    const stopped = await h.adapter.stopInteractiveTerminals(SESSION);
    assert.equal(stopped, 1);
    assert.ok(await waitUntil(async () => !(await groupAlive(secondPid)), 8000));

    const third = await h.start("sleep 60", { timeoutMs: 200 });
    await h.adapter.close();
    assert.equal(await groupAlive(third.pid!), false);
  } finally {
    await h.cleanup();
  }
});

test("the watcher ends the group when the owning process dies", { skip }, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-terminal-owner-"));
  try {
    const pidFile = join(root, "pid");
    const owner = join(root, "owner.mts");
    const adapterPath = new URL("../src/exec/node-execution-adapter.ts", import.meta.url).pathname;
    await writeFile(
      owner,
      `import { writeFile } from "node:fs/promises";
import { NodeExecutionAdapter } from ${JSON.stringify(adapterPath)};
const adapter = new NodeExecutionAdapter({ outputRootDir: ${JSON.stringify(join(root, "exec"))} });
const result = await adapter.startTerminal(
  { command: "trap '' TERM HUP INT; sleep 60", cwd: ${JSON.stringify(root)}, cols: 80, rows: 24, trace: { sessionId: "s" } as never },
  { timeoutMs: 300 },
);
await writeFile(${JSON.stringify(pidFile)}, String(result.pid));
setInterval(() => {}, 1000);
`,
    );
    const tsx = new URL("../../../../../node_modules/.bin/tsx", import.meta.url).pathname;
    const child = execFileAsync(tsx, [owner], { timeout: 30_000 }).catch(() => undefined);
    const ready = await waitUntil(async () => (await readFile(pidFile, "utf8").catch(() => "")).length > 0, 20_000);
    assert.ok(ready, "owner did not start a terminal");
    const pid = Number(await readFile(pidFile, "utf8"));
    assert.ok(await processAlive(pid));
    const { stdout } = await execFileAsync("pgrep", ["-f", owner]);
    for (const ownerPid of stdout.split("\n").map(Number).filter((value) => value > 0)) {
      try {
        process.kill(ownerPid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    await child;
    assert.ok(await waitUntil(async () => !(await groupAlive(pid)), 10_000), "terminal survived its owner");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Row 2841: the agent lists the terminals it started and sees which are running, exited or stopped; one session never sees another's.
test("listTerminals shows this session's terminals with their state, never another session's", { skip }, async () => {
  const h = await harness();
  try {
    assert.deepEqual(h.adapter.listTerminals(SESSION), [], "nothing is listed before a terminal starts");
    const server = await h.start("sleep 60", { timeoutMs: 300 });
    const quick = await h.start("echo done; exit 3", { waitFor: "done", timeoutMs: 5000 });
    const other = await h.adapter.startTerminal(
      { command: "sleep 60", cwd: h.root, cols: 100, rows: 30, trace: { traceId: "t", spanId: "s", sessionId: "someone-else", attributes: { toolCallId: "c2" } } as never },
      { timeoutMs: 300 },
    );
    await waitUntil(async () => h.adapter.listTerminals(SESSION).some((t) => t.terminalId === quick.terminalId && t.status === "exited"), 5000);
    const listed = h.adapter.listTerminals(SESSION);
    assert.deepEqual(listed.map((t) => t.terminalId).sort(), [server.terminalId, quick.terminalId].sort(), "only this session's terminals");
    assert.equal(listed.find((t) => t.terminalId === server.terminalId)?.status, "running");
    assert.equal(listed.find((t) => t.terminalId === server.terminalId)?.command, "sleep 60");
    const finished = listed.find((t) => t.terminalId === quick.terminalId);
    assert.equal(finished?.status, "exited");
    assert.equal(finished?.exitCode, 3);
    assert.ok(finished?.startedAt instanceof Date);
    await h.adapter.closeTerminal(server.terminalId, SESSION);
    const after = h.adapter.listTerminals(SESSION).find((t) => t.terminalId === server.terminalId);
    assert.equal(after?.status, "stopped", "a terminal the agent closed is listed as stopped");
    assert.equal(h.adapter.listTerminals("someone-else").find((t) => t.terminalId === other.terminalId)?.status, "running", "the other session's terminal is untouched");
  } finally {
    await h.cleanup();
  }
});

// Row 2905: stopInteractiveTerminals (what a failed or stopped run calls) ends this session's running programs and nobody else's.
test("stopInteractiveTerminals ends this session's running terminals and only those", { skip }, async () => {
  const h = await harness();
  try {
    const mine = await h.start("sleep 60", { timeoutMs: 300 });
    const other = await h.adapter.startTerminal(
      { command: "sleep 60", cwd: h.root, cols: 100, rows: 30, trace: { traceId: "t", spanId: "s", sessionId: "other-task", attributes: { toolCallId: "c3" } } as never },
      { timeoutMs: 300 },
    );
    assert.equal(await processAlive(mine.pid ?? 0), true);
    assert.equal(await h.adapter.stopInteractiveTerminals(SESSION), 1);
    assert.equal(await waitUntil(async () => !(await processAlive(mine.pid ?? 0)), 8000), true, "the failed task's program is gone");
    assert.equal(await processAlive(other.pid ?? 0), true, "another task's program keeps running");
    assert.equal(h.adapter.listTerminals(SESSION).find((t) => t.terminalId === mine.terminalId)?.status, "stopped");
  } finally {
    await h.cleanup();
  }
});
