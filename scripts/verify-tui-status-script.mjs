// Real built CLI in disposable POSIX pseudo-terminals; xterm.js parses the emitted screen.
// Run: node --import tsx scripts/verify-tui-status-script.mjs
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import pty from "node-pty";
import xterm from "@xterm/xterm";
import {
  CLI_BUNDLE,
  createIsolatedHome,
} from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";

const fixture = await createIsolatedHome();
const receipt = {
  directory: fixture.home,
  scope:
    "Built provider-free CLI, real POSIX PTY, installed xterm.js parser; no desktop terminal window",
  checks: [],
};
const prefsPath = join(fixture.home, ".orvlet", "cli", "tui.json");
const eventsPath = join(fixture.home, "status-events.jsonl");
const scriptPath = join(fixture.home, "status with spaces.mjs");
await writeFile(
  scriptPath,
  `import {appendFileSync} from 'node:fs';let input='';for await(const chunk of process.stdin)input+=chunk;appendFileSync(${JSON.stringify(eventsPath)},JSON.stringify({pid:process.pid,argv:process.argv.slice(2),input:JSON.parse(input),envKeys:Object.keys(process.env)})+'\\n');console.log('\\x1b[31mLOCAL STATUS OK\\x1b[0m \\u754c\\x1b]0;bad-status-title\\x07\\u202e');`,
);
const argv = [process.execPath, scriptPath, "Mixed Case", "", "$(literal)"];
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const readPrefs = async () => JSON.parse(await readFile(prefsPath, "utf8"));
const events = async () =>
  (await readFile(eventsPath, "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
const sessions = [];
async function persist() {
  await writeFile(join(fixture.home, "receipt.json"), JSON.stringify(receipt, null, 2));
}
async function waitFor(read, predicate, label, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(40);
  }
  throw new Error(`Timed out: ${label}`);
}
async function open(name) {
  const terminal = new xterm.Terminal({
    cols: 110,
    rows: 32,
    scrollback: 1000,
    allowProposedApi: true,
  });
  let raw = "",
    parsed = Promise.resolve(),
    closed;
  const child = pty.spawn(process.execPath, [CLI_BUNDLE, "tui", "--no-color"], {
    cwd: fixture.workspace,
    cols: 110,
    rows: 32,
    name: "xterm-256color",
    env: { ...fixture.env, TERM: "xterm-256color", ANTHROPIC_API_KEY: "must-not-forward" },
  });
  terminal.onData((data) => child.write(data));
  child.onData((data) => {
    raw += data;
    parsed = parsed.then(() => new Promise((resolve) => terminal.write(data, resolve)));
  });
  const exit = new Promise((resolve) =>
    child.onExit((value) => {
      closed = value;
      resolve(value);
    }),
  );
  const screen = async () => {
    await parsed;
    return Array.from(
      { length: terminal.rows },
      (_, index) =>
        terminal.buffer.active
          .getLine(terminal.buffer.active.viewportY + index)
          ?.translateToString(true) ?? "",
    ).join("\n");
  };
  const session = {
    name,
    child,
    screen,
    async send(command) {
      child.write(command);
      await delay(100);
      child.write("\r");
    },
    async capture(label) {
      const file = join(fixture.home, `${name}-${label}.txt`);
      await writeFile(file, await screen());
      return file;
    },
    async stop() {
      if (!closed) child.kill("SIGTERM");
      await Promise.race([
        exit,
        delay(4000).then(() => {
          if (!closed) child.kill("SIGKILL");
        }),
      ]);
      if (!closed) await waitFor(async () => closed, Boolean, "CLI exit", 2000);
      await parsed;
      await writeFile(join(fixture.home, `${name}.ansi`), raw);
      terminal.dispose();
      return closed;
    },
    raw: () => raw,
  };
  sessions.push(session);
  await waitFor(screen, (text) => text.includes("model") || text.includes("Model"), "TUI ready");
  return session;
}
try {
  const first = await open("configure");
  assert.equal((await events()).length, 0, "script is off by default");
  await first.send(`/statusline script ${JSON.stringify(argv)}`);
  await waitFor(first.screen, (text) => text.includes("LOCAL STATUS OK"), "live script status");
  assert.deepEqual((await readPrefs()).statusLineScript, argv);
  const firstEvents = await events();
  assert.deepEqual(firstEvents[0].argv, argv.slice(2));
  assert.equal(firstEvents[0].input.version, 1);
  assert.equal(firstEvents[0].input.prompt, undefined);
  assert.ok(!firstEvents[0].envKeys.includes("ANTHROPIC_API_KEY"));
  assert.ok(!firstEvents[0].envKeys.some((key) => key.startsWith("ORVLET_")));
  assert.ok(!first.raw().includes("bad-status-title"));
  receipt.checks.push({
    check:
      "Explicit command saves exact argv and renders sanitized script output via real CLI process",
    screen: await first.capture("enabled"),
  });
  await persist();
  await first.stop();
  const beforeRestart = (await events()).length;
  const restarted = await open("restart");
  await waitFor(
    restarted.screen,
    (text) => text.includes("LOCAL STATUS OK"),
    "saved script on restart",
  );
  assert.ok((await events()).length > beforeRestart);
  receipt.checks.push({
    check: "Saved script executes and renders after real CLI restart",
    screen: await restarted.capture("enabled"),
  });
  await restarted.send("/statusline script off");
  await waitFor(readPrefs, (prefs) => prefs.statusLineScript === null, "disabled persisted");
  await waitFor(
    restarted.screen,
    (text) => !text.includes("LOCAL STATUS OK"),
    "built-in fallback after disable",
  );
  const disabledCount = (await events()).length;
  await restarted.send("/status");
  await delay(300);
  assert.equal((await events()).length, disabledCount);
  receipt.checks.push({
    check: "Disable restores builtin status and later local commands do not rerun the script",
    screen: await restarted.capture("disabled"),
  });
  await persist();
  await restarted.stop();
  const hungScript = join(fixture.home, "hung-status.mjs");
  const pidPath = join(fixture.home, "hung.pid");
  await writeFile(
    hungScript,
    `import {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(pidPath)},String(process.pid));setInterval(()=>{},1000);`,
  );
  const final = await open("timeout");
  await final.send(`/statusline script ${JSON.stringify([process.execPath, hungScript])}`);
  await waitFor(
    final.screen,
    (text) => text.includes("timed out; suspended"),
    "visible timeout fallback",
  );
  const childPid = Number(await readFile(pidPath, "utf8"));
  assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
  receipt.checks.push({
    check: "Hung script is terminated and actual TUI visibly reports suspended fallback",
    screen: await final.capture("suspended"),
  });
  await final.send("/statusline default");
  await waitFor(readPrefs, (prefs) => prefs.statusLineScript === null, "default disables");
  await waitFor(
    final.screen,
    (text) => !text.includes("timed out; suspended"),
    "default restores normal status",
  );
  receipt.checks.push({
    check: "Default command clears the failure and persists disabled state",
    screen: await final.capture("default"),
  });
  await final.stop();
  receipt.status = "passed";
} catch (error) {
  receipt.status = "failed";
  receipt.error = String(error);
  for (const session of sessions) await session.capture("failure").catch(() => undefined);
  throw error;
} finally {
  for (const session of sessions) await session.stop().catch(() => undefined);
  await persist();
  console.log(
    JSON.stringify({
      receipt: join(fixture.home, "receipt.json"),
      checks: receipt.checks.length,
      status: receipt.status,
    }),
  );
}
