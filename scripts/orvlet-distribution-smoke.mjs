// Verify the distribution package outside the repository, to avoid the developer's node_modules masking missing TUI/native/worker and dependencies.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const archive = process.argv[2];
assert.ok(archive, "Usage: node scripts/orvlet-distribution-smoke.mjs <archive.tar.gz>");
const directory = await realpath(await mkdtemp(join(tmpdir(), "orvlet-release-smoke-")));
const root = join(directory, "orvlet");
const runner = join(root, "bin/orvlet.mjs");
const workspace = join(directory, "workspace");
const env = {
  PATH: process.env.PATH,
  HOME: directory,
  USERPROFILE: directory,
  TMPDIR: directory,
  LANG: "en_US.UTF-8",
  ORVLET_DISABLE_FOUNDATION_MODELS_BRIDGE: "1",
  ORVLET_DISABLE_ORVLET_ENGINE: "1",
  ORVLET_PURE_CPU: "1",
  ORVLET_LOCAL_RUNTIME_DETECTION: "off",
  ORVLET_DATA_BASE_DIR: join(directory, "data"),
  NODE_PATH: "",
  NODE_OPTIONS: "",
  TERM: "xterm-256color",
};
let terminal;
try {
  await exec("tar", ["-xzf", resolve(archive), "-C", directory]);
  await mkdir(workspace);
  await exec(process.execPath, [runner, "--help"], { cwd: workspace, env });
  const version = (
    await exec(process.execPath, [runner, "--version"], { cwd: workspace, env })
  ).stdout.trim();
  const require = createRequire(join(root, "package.json"));
  const pty = require("node-pty");
  const runtimeCheck = join(root, "agent/check-tui.mjs");
  await writeFile(
    runtimeCheck,
    'import { runTui } from "@orvlet/tui"; if (typeof runTui !== "function") throw new Error("Missing TUI export"); console.log("tui-runtime-ok");',
  );
  const imported = await exec(process.execPath, [runtimeCheck], { cwd: workspace, env });
  assert.match(imported.stdout, /tui-runtime-ok/);

  terminal = pty.spawn(process.execPath, [runner], { cwd: workspace, env, cols: 110, rows: 32 });
  let screen = "";
  let terminalExit;
  terminal.onData((data) => {
    screen += data;
  });
  const tuiExited = new Promise((done) =>
    terminal.onExit((event) => {
      terminalExit = event;
      done(event);
    }),
  );
  await until(
    () =>
      /Orvlet/.test(screen) && /(?:Type a prompt|model setup required|No available models)/i.test(screen),
    "TUI initialized render",
    () => screen,
  );
  assert.equal(terminalExit, undefined, screen);
  assert.doesNotMatch(screen, /Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND/);
  // Keep the real keyboard out of the loop; do not send a prompt or call the model.
  terminal.write("\u0003");
  await setTimeout(200);
  if (!terminalExit) terminal.write("\u0003");
  const tuiExit = await Promise.race([
    tuiExited,
    setTimeout(8000, undefined, { ref: false }).then(() => {
      throw new Error("TUI keyboard exit timed out");
    }),
  ]);
  assert.equal(tuiExit.exitCode, 0, screen);
  terminal = undefined;

  const probe = resolve(import.meta.dirname, "orvlet-distribution/check-extracted.mjs");
  const { stdout } = await exec(process.execPath, [probe, root], { cwd: workspace, env, timeout: 60000 });
  const acceptance = JSON.parse(stdout);
  assert.equal(acceptance.passed, true);
  assert.equal(acceptance.version, version);
  console.log(JSON.stringify({
    version, platform: process.platform, arch: process.arch,
    tui: "native import, initialized render, keyboard exit passed",
    web: "HTML, server-info, workspace, WebSocket, shutdown passed",
    isolated: true, acceptance,
  }));
} finally {
  terminal?.kill();
  await rm(directory, { recursive: true, force: true });
}

async function until(check, label, diagnostic) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await setTimeout(100);
  }
  throw new Error(`${label} timed out:\n${diagnostic()}`);
}
