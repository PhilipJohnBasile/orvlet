// Built CLI and real POSIX PTY acceptance; only disposable configuration/profile files are used.
import assert from "node:assert/strict";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import pty from "node-pty";
import xterm from "@xterm/xterm";
import {
  CLI_BUNDLE,
  createIsolatedHome,
  runCli,
} from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";

const fixture = await createIsolatedHome();
const receipt = {
  directory: fixture.home,
  scope:
    "Built provider-free CLI; actual POSIX PTY parsed by xterm.js. No desktop terminal window or release qualification.",
  checks: [],
};
const user = join(fixture.home, ".orvlet", "cli", "config.json");
const project = join(fixture.workspace, ".orvlet", "config.json");
await mkdir(join(fixture.workspace, ".orvlet", "commands"), { recursive: true });
await writeFile(
  user,
  JSON.stringify({
    logging: { level: "debug", format: "json" },
    plugins: { enabled: false, options: { "demo@local": { arbitrary: "PRIVATE-PLUGIN-VALUE" } } },
    permission: { allowedTools: ["PRIVATE-TOOL"] },
  }),
);
await writeFile(
  project,
  JSON.stringify({
    logging: { format: "json" },
    mcp: {
      servers: {
        off: {
          type: "stdio",
          command: "must-not-run-provenance-fixture",
          enabled: false,
          args: ["PRIVATE-ARGV"],
          env: { TOKEN: "PRIVATE-TOKEN" },
        },
      },
    },
  }),
);
const collision = join(fixture.workspace, ".orvlet", "commands", "debug-config.md");
await writeFile(collision, "---\ndescription: must not execute\n---\nPRIVATE-CUSTOM-PROMPT\n");
const canonicalProject = await realpath(project);
const original = await Promise.all([readFile(user), readFile(project), readFile(collision)]);
fixture.env.ORVLET_HTTP_TIMEOUT = "77";
const privatePattern =
  /PRIVATE-PLUGIN-VALUE|PRIVATE-TOOL|PRIVATE-ARGV|PRIVATE-TOKEN|PRIVATE-CUSTOM-PROMPT|must-not-run-provenance-fixture/;
const persist = () =>
  writeFile(join(fixture.home, "receipt.json"), JSON.stringify(receipt, null, 2));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let session;
async function run(args) {
  const result = await runCli(args, {
    cwd: fixture.workspace,
    env: fixture.env,
    timeoutMs: 20_000,
  });
  assert.doesNotMatch(result.stdout, privatePattern);
  return result;
}
async function waitFor(read, match, label, timeout = 15_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read();
    if (match(value)) return value;
    await delay(50);
  }
  throw Error(`Timed out: ${label}`);
}
async function open() {
  const terminal = new xterm.Terminal({
    cols: 120,
    rows: 38,
    scrollback: 1000,
    allowProposedApi: true,
  });
  const child = pty.spawn(process.execPath, [CLI_BUNDLE, "tui", "--no-color"], {
    cwd: fixture.workspace,
    cols: 120,
    rows: 38,
    name: "xterm-256color",
    env: { ...fixture.env, TERM: "xterm-256color" },
  });
  let raw = "",
    parsed = Promise.resolve(),
    closed;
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
      (_, i) =>
        terminal.buffer.active
          .getLine(terminal.buffer.active.viewportY + i)
          ?.translateToString(true) ?? "",
    ).join("\n");
  };
  return {
    screen,
    async send(command) {
      child.write(command);
      await delay(100);
      child.write("\r");
    },
    async capture(name) {
      const path = join(fixture.home, `${name}.txt`);
      await writeFile(path, await screen());
      return path;
    },
    async stop() {
      if (!closed) child.kill("SIGTERM");
      await Promise.race([
        exit,
        delay(4000).then(() => {
          if (!closed) child.kill("SIGKILL");
        }),
      ]);
      if (!closed) await waitFor(async () => closed, Boolean, "CLI process cleanup", 2000);
      await parsed;
      assert.doesNotMatch(raw, privatePattern);
      await writeFile(join(fixture.home, "tui.ansi"), raw);
      terminal.dispose();
    },
  };
}
try {
  const all = await run(["exec", "/debug-config --json"]);
  assert.equal(all.code, 0, all.stderr);
  const report = JSON.parse(all.stdout);
  const entry = (key) => {
    const found = report.entries.find((item) => item.key === key);
    assert.ok(found, key);
    return found;
  };
  assert.equal(entry("logging.format").sources[0].path, canonicalProject);
  assert.equal(entry("logging.level").operation, "default-fallback");
  assert.equal(entry("logging.level").resetBy.path, canonicalProject);
  assert.equal(entry("network.timeout").sources[0].label, "Environment: ORVLET_HTTP_TIMEOUT");
  assert.equal(entry('plugins.options["demo@local"].arbitrary').redacted, true);
  assert.equal(entry("mcp.servers.off.args").sources[0].path, canonicalProject);
  await writeFile(join(fixture.home, "headless-report.json"), all.stdout);
  receipt.checks.push(
    "Built provider-free headless report traces project, environment, default fallback, MCP and redacted custom values; builtin collision never dispatched",
  );
  await persist();

  const override = await run(["exec", "/debug-config permission.mode --json", "--mode", "plan"]);
  assert.equal(override.code, 0, override.stderr);
  const mode = JSON.parse(override.stdout).entries[0];
  assert.equal(mode.value, "plan");
  assert.equal(mode.sources[0].scope, "cli");
  const invalid = await run(["exec", "/debug-config --bad"]);
  assert.equal(invalid.code, 1);
  assert.match(invalid.stdout, /Usage:/);
  const absent = await run(["exec", "/debug-config not-present"]);
  assert.equal(absent.code, 0);
  assert.match(absent.stdout, /No matching/);
  receipt.checks.push(
    "Built explicit CLI mode origin, invalid argument exit1, absent prefix and read-only headless routing",
  );
  await persist();

  session = await open();
  await waitFor(
    session.screen,
    (screen) => /model|Model/.test(screen),
    "TUI ready without provider",
  );
  await session.send("/debug-config logging.format");
  await waitFor(
    session.screen,
    (screen) => screen.includes("logging.format = json") && screen.includes("Project config"),
    "live provenance report",
  );
  receipt.checks.push({
    check: "Actual TUI command displays startup value and project origin without provider setup",
    screen: await session.capture("tui-project"),
  });
  await persist();
  await session.send("/debug-config mcp.servers.off.args");
  await waitFor(
    session.screen,
    (screen) => screen.includes("mcp.servers.off.args = [redacted array: 1 items]"),
    "redacted actual TUI report",
  );
  receipt.checks.push({
    check: "Actual TUI displays redacted MCP array with source provenance",
    screen: await session.capture("tui-redacted"),
  });
  await session.stop();
  session = undefined;
  assert.deepEqual(
    await Promise.all([readFile(user), readFile(project), readFile(collision)]),
    original,
  );
  receipt.checks.push(
    "User/project/custom-command source files remain byte-identical after all inspection; task-owned PTY child exited",
  );
  receipt.status = "passed";
} catch (error) {
  receipt.status = "failed";
  receipt.error = error instanceof Error ? error.message : String(error);
  await session?.capture("failure").catch(() => undefined);
  throw error;
} finally {
  await session?.stop().catch(() => undefined);
  await persist();
  console.log(
    JSON.stringify({
      receipt: join(fixture.home, "receipt.json"),
      status: receipt.status,
      checks: receipt.checks.length,
    }),
  );
}
