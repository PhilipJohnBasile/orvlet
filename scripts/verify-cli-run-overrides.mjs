// Built CLI configuration and actual runtime effect, in a disposable home and POSIX PTY.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import pty from "node-pty";
import xterm from "@xterm/xterm";
import {
  CLI_BUNDLE,
  createIsolatedHome,
  runCli,
  startFakeModel,
} from "../apps/orvlet-cli/packages/cli/test/headless-harness.ts";

const model = await startFakeModel([
  { text: "enabled runtime" },
  { text: "disabled runtime" },
  { text: "restored runtime" },
  { text: "compact-supported runtime" },
]);
const fixture = await createIsolatedHome(model.port);
const receipt = {
  directory: fixture.home,
  scope:
    "Built CLI, real isolated stdio MCP child and scripted loopback provider; actual POSIX PTY/xterm parser. No hosted model, desktop terminal, or OS notification claim.",
  checks: [],
};
const user = join(fixture.home, ".orvlet", "cli", "config.json");
const project = join(fixture.workspace, ".orvlet", "config.json");
const marker = join(fixture.home, "mcp-started.ndjson");
const childScript = join(fixture.home, "mcp-fixture.mjs");
await mkdir(join(fixture.workspace, ".orvlet"), { recursive: true });
await writeFile(
  childScript,
  `
import { appendFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
await appendFile(process.argv[2], JSON.stringify({pid:process.pid})+'\\n');
const input = createInterface({input:process.stdin});
input.on('line', (line) => {
  const message=JSON.parse(line);
  if(message.id===undefined) return;
  const result=message.method==='initialize' ? {protocolVersion:message.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'run-override-fixture',version:'1'}}
    : message.method==='tools/list' ? {tools:[{name:'override_probe',description:'Per-run override fixture',inputSchema:{type:'object',properties:{}}}]}
    : message.method==='tools/call' ? {content:[{type:'text',text:'fixture'}]} : {};
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:message.id,result})+'\\n');
});
input.on('close',()=>process.exit(0));
`,
);
await writeFile(
  user,
  JSON.stringify({
    features: { mcp: false },
    logging: { format: "json" },
    mcp: {
      servers: {
        run_override: {
          type: "stdio",
          command: process.execPath,
          args: [childScript, marker],
          protocolVersion: "legacy",
        },
      },
    },
  }),
);
await writeFile(
  project,
  JSON.stringify({ network: { timeout: 101 }, plugins: { enabled: false } }),
);
const original = await Promise.all([readFile(user), readFile(project)]);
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
async function open(extraArgs = []) {
  const terminal = new xterm.Terminal({
    cols: 120,
    rows: 38,
    scrollback: 1000,
    allowProposedApi: true,
  });
  const child = pty.spawn(process.execPath, [CLI_BUNDLE, "tui", "--no-color", ...extraArgs], {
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
      await writeFile(join(fixture.home, "tui.ansi"), raw);
      terminal.dispose();
    },
  };
}
const reportEntry = (result, key) => {
  assert.equal(result.code, 0, result.stderr);
  const entry = JSON.parse(result.stdout).entries.find((entry) => entry.key === key);
  assert.ok(entry, key);
  return entry;
};
const starts = async () =>
  (
    await readFile(marker, "utf8").catch((error) => {
      if (error.code === "ENOENT") return "";
      throw error;
    })
  )
    .trim()
    .split("\n")
    .filter(Boolean)
    .map(JSON.parse);
const tools = (request) => JSON.stringify(request?.tools ?? []);
try {
  const providerFree = await createIsolatedHome();
  try {
    const result = await runCli(
      ["exec", "/debug-config network.timeout --json", "--config", "network.timeout=55"],
      { cwd: providerFree.workspace, env: providerFree.env, timeoutMs: 20_000 },
    );
    assert.equal(reportEntry(result, "network.timeout").value, "55");
  } finally {
    await providerFree.cleanup();
  }
  const configured = await run([
    "exec",
    "/debug-config network.timeout --json",
    "--config",
    "network.timeout=212",
  ]);
  assert.equal(reportEntry(configured, "network.timeout").value, "212");
  assert.equal(reportEntry(configured, "network.timeout").sources[0].scope, "cli");
  const dedicated = await run([
    "exec",
    "/debug-config permission.mode --json",
    "--config",
    'permission.mode="edit"',
    "--mode",
    "plan",
  ]);
  assert.equal(reportEntry(dedicated, "permission.mode").value, "plan");
  const full = await run([
    "exec",
    "/debug-config permission.mode --json",
    "--config",
    'permission.mode="yolo"',
  ]);
  assert.match(full.stderr, /Full access/);
  assert.equal(reportEntry(full, "permission.mode").value, "yolo");
  receipt.checks.push(
    "Built provider-free and configured headless generic override provenance, dedicated exact-field precedence, and explicit Full-access notice",
  );
  await persist();

  for (const args of [
    ["exec", "NEVER-SENT", "--config", 'network.timeout="PRIVATE"'],
    ["review", "--config", 'permission.mode="yolo"'],
    ["app-server", "--disable", "memory"],
  ]) {
    const result = await run(args);
    assert.equal(result.code, 1, result.stderr);
    assert.doesNotMatch(result.stderr, /PRIVATE/);
  }
  assert.equal(model.turnRequests.length, 0);
  assert.equal((await starts()).length, 0);
  receipt.checks.push(
    "Invalid/reserved/unsupported input and review widening refuse before any provider turn or MCP child",
  );
  await persist();

  const enabled = await run(["exec", "OVERRIDE-ENABLED", "--enable", "mcp"]);
  assert.equal(enabled.code, 0, enabled.stderr);
  assert.match(tools(model.turnRequests.at(-1)), /override_probe/);
  const started = await starts();
  assert.equal(started.length, 1);
  await waitFor(
    async () => {
      try {
        process.kill(started[0].pid, 0);
        return false;
      } catch (error) {
        if (error.code === "ESRCH") return true;
        throw error;
      }
    },
    Boolean,
    "owned MCP child cleanup",
  );
  const disabled = await run(["exec", "OVERRIDE-DISABLED", "--disable", "mcp"]);
  assert.equal(disabled.code, 0, disabled.stderr);
  assert.doesNotMatch(tools(model.turnRequests.at(-1)), /override_probe/);
  assert.equal((await starts()).length, 1);
  const restored = await run(["exec", "OVERRIDE-RESTORED"]);
  assert.equal(restored.code, 0, restored.stderr);
  assert.doesNotMatch(tools(model.turnRequests.at(-1)), /override_probe/);
  assert.equal((await starts()).length, 1);
  receipt.checks.push({
    check:
      "Actual enabled MCP subprocess/tool advertisement, disabled no-spawn/no-tool, next invocation saved false, child cleaned",
    childPid: started[0].pid,
    providerTurns: model.turnRequests.length,
  });
  await persist();

  const compactSupported = await run(["exec", "NEVER-SENT", "--enable", "compact"]);
  assert.equal(compactSupported.code, 0, compactSupported.stderr);
  assert.match(compactSupported.stdout, /compact-supported runtime/);
  assert.equal(model.turnRequests.length, 4);
  assert.match(JSON.stringify(model.turnRequests.at(-1)?.messages ?? []), /NEVER-SENT/);
  assert.doesNotMatch(tools(model.turnRequests.at(-1)), /override_probe/);
  assert.equal((await starts()).length, 1);
  const compactConfig = await run([
    "exec", "/debug-config features.compact --json", "--enable", "compact",
  ]);
  assert.equal(reportEntry(compactConfig, "features.compact").value, "true");
  assert.equal(reportEntry(compactConfig, "features.compact").sources[0].scope, "cli");
  assert.deepEqual(await Promise.all([readFile(user), readFile(project)]), original);
  receipt.checks.push(
    "Supported compact flag reaches a normal scripted turn and CLI configuration origin without changing saved files or enabling MCP",
  );
  await persist();

  const fresh = await run(["exec", "/new", "--output-format", "json"]);
  assert.equal(fresh.code, 0, fresh.stderr);
  const sessionId = JSON.parse(fresh.stdout).sessionId;
  assert.ok(sessionId);
  const resumed = await run([
    "exec",
    "/debug-config network.timeout --json",
    "--resume",
    sessionId,
    "--config",
    "network.timeout=414",
  ]);
  assert.equal(reportEntry(resumed, "network.timeout").value, "414");
  const continued = await run(["exec", "/debug-config network.timeout --json", "-c"]);
  assert.equal(reportEntry(continued, "network.timeout").value, "101");
  receipt.checks.push(
    "Cold resume receives explicit per-run patch; -c remains continue and a new invocation restores original file value",
  );
  await persist();

  session = await open(["--config", "network.timeout=313", "--disable", "mcp"]);
  await waitFor(session.screen, (screen) => /model|Model/.test(screen), "TUI ready");
  await session.send("/debug-config network.timeout");
  await waitFor(
    session.screen,
    (screen) => screen.includes("network.timeout = 313") && screen.includes("CLI/runtime override"),
    "live TUI CLI origin",
  );
  receipt.checks.push({
    check: "Actual TUI displays per-run override and CLI origin",
    screen: await session.capture("tui-override"),
  });
  await session.stop();
  session = undefined;
  const reset = await run(["exec", "/debug-config network.timeout --json"]);
  assert.equal(reportEntry(reset, "network.timeout").value, "101");
  assert.equal(reportEntry(reset, "network.timeout").sources[0].scope, "project");
  assert.deepEqual(await Promise.all([readFile(user), readFile(project)]), original);
  receipt.checks.push(
    "Fresh invocation restores project setting; user/project bytes unchanged; PTY and MCP children exited",
  );
  receipt.status = "passed";
} catch (error) {
  receipt.status = "failed";
  receipt.error = error instanceof Error ? error.stack : String(error);
  await session?.capture("failure").catch(() => undefined);
  throw error;
} finally {
  await session?.stop().catch(() => undefined);
  await model.close();
  await persist();
  console.log(JSON.stringify(receipt, null, 2));
}
