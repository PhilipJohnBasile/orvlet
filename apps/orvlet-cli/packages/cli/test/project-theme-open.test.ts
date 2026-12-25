// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/project-theme-open.test.ts
// `orvlet project`, `orvlet theme`, `orvlet open`, `orvlet app` (specs/project-theme-cli.md, rows 3168, 3169, 3171):
// argument handling, id and path resolution, theme file validation, SSH refusal, the launch decision of `open`,
// and the confirmation of `app`, against a recording fake of the bridge call.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { after, before } from "node:test";
import { McpBridgeClientError } from "../src/mcp-serve/bridge-client.ts";
import { runOpenCommand } from "../src/open-command.ts";
import { runProjectCommand } from "../src/project-command.ts";
import { runThemeCommand } from "../src/theme-command.ts";

let dir: string;
before(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-project-cli-")));
});
after(() => rm(dir, { recursive: true, force: true }));

type Call = { method: string; params: unknown };
function context(argv: string[], answers: Record<string, unknown | ((params: unknown) => unknown)>, extra: Record<string, unknown> = {}) {
  const out = new PassThrough();
  const err = new PassThrough();
  const calls: Call[] = [];
  const read = (stream: PassThrough) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    return () => Buffer.concat(chunks).toString("utf8");
  };
  const stdout = read(out);
  const stderr = read(err);
  return {
    context: {
      argv,
      stdout: out,
      stderr: err,
      env: { ORVLET_MCP_BRIDGE_FILE: join(dir, "bridge.json") },
      version: "test",
      cwd: () => dir,
      call: (async (method: string, params: unknown) => {
        calls.push({ method, params });
        const answer = answers[method];
        if (answer instanceof Error) throw answer;
        return typeof answer === "function" ? answer(params) : answer;
      }) as never,
      ...extra,
    },
    calls,
    stdout,
    stderr,
  };
}
const workspaces = (...entries: Array<[string, boolean?]>) => ({
  workspaces: entries.map(([workspace, remote]) => ({ name: workspace, workspace, remote: remote ?? false, noProject: false })),
});

test("project add sends the canonical folder and prints the id; --json prints an object", async () => {
  const real = join(dir, "real");
  await mkdir(real);
  await symlink(real, join(dir, "link"));
  const run = context(["add", "link"], { "projects.add": (p: { path: string }) => ({ workspace: p.path, name: "real", added: true }) });
  assert.equal(await runProjectCommand(run.context), 0);
  assert.deepEqual(run.calls, [{ method: "projects.add", params: { path: real } }]);
  assert.equal(run.stdout(), `${real}\n`);
  const json = context(["add", real, "--json"], { "projects.add": { workspace: real, name: "real", added: false } });
  assert.equal(await runProjectCommand(json.context), 0);
  assert.deepEqual(JSON.parse(json.stdout()), { ok: true, id: real, name: "real", added: false });
});

test("project rename and remove accept an id or a folder path and refuse unknown ones with exit 1", async () => {
  const real = join(dir, "real");
  const list = workspaces([real], ["host:/srv/app", true]);
  const rename = context(["rename", "link", "Fresh name"], { "workspaces.list": list, "projects.rename": { workspace: real, name: "Fresh name" } });
  assert.equal(await runProjectCommand(rename.context), 0);
  assert.deepEqual(rename.calls.at(-1), { method: "projects.rename", params: { workspace: real, name: "Fresh name" } });
  const byId = context(["remove", real], { "workspaces.list": list, "projects.remove": { workspace: real, removed: true } });
  assert.equal(await runProjectCommand(byId.context), 0);
  assert.deepEqual(byId.calls.at(-1), { method: "projects.remove", params: { workspace: real } });
  const remote = context(["remove", "/srv/app"], { "workspaces.list": list });
  assert.equal(await runProjectCommand(remote.context), 1, "a path never selects a remote project");
  assert.match(remote.stderr(), /Unknown project/u);
  assert.equal(remote.calls.length, 1);
  const unknown = context(["remove", "nope", "--json"], { "workspaces.list": list });
  assert.equal(await runProjectCommand(unknown.context), 1);
  assert.equal(JSON.parse(unknown.stdout()).ok, false);
  const wrong = context(["rename", "only-one"], {});
  assert.equal(await runProjectCommand(wrong.context), 1);
  assert.equal(wrong.calls.length, 0);
});

test("a bridge that is not running is reported with exit 1", async () => {
  const run = context(["list"], { "workspaces.list": new McpBridgeClientError("not_running", "Orvlet is not running, or off.") });
  assert.equal(await runProjectCommand(run.context), 1);
  assert.match(run.stderr(), /not running/u);
});

const goodTheme = { name: "Sea", light: { background: "#ffffff", foreground: "#111111" }, dark: { background: "#101418" } };
test("theme set validates a file, names it --id or the file name, rejects unknown ids and unreadable files", async () => {
  await writeFile(join(dir, "sea.json"), JSON.stringify(goodTheme));
  await writeFile(join(dir, "nameless.json"), JSON.stringify({ light: goodTheme.light }));
  await writeFile(join(dir, "bad.json"), JSON.stringify({ name: "Bad", light: { background: "not-a-color" } }));
  await writeFile(join(dir, "broken.json"), "{ nope");
  const state = { colorTheme: "custom", customThemeName: "Sea", slotOverrides: false };
  const ok = context(["set", "sea.json"], { "theme.set": state });
  assert.equal(await runThemeCommand(ok.context), 0);
  assert.deepEqual(ok.calls, [{ method: "theme.set", params: { custom: goodTheme } }]);
  const named = context(["set", "sea.json", "--id", "Harbour"], { "theme.set": state });
  assert.equal(await runThemeCommand(named.context), 0);
  assert.equal((named.calls[0]!.params as { custom: { name: string } }).custom.name, "Harbour");
  const nameless = context(["set", "nameless.json"], { "theme.set": state });
  assert.equal(await runThemeCommand(nameless.context), 0);
  assert.equal((nameless.calls[0]!.params as { custom: { name: string } }).custom.name, "nameless");
  for (const [args, pattern] of [
    [["set", "bad.json"], /Invalid theme/u],
    [["set", "broken.json"], /not valid JSON/u],
    [["set", "missing.json"], /Cannot read the theme file/u],
    [["set", "no-such-theme"], /Unknown theme id/u],
    [["set", "custom"], /Unknown theme id/u],
  ] as const) {
    const run = context([...args], { "theme.set": state });
    assert.equal(await runThemeCommand(run.context), 1, args.join(" "));
    assert.match(run.stderr(), pattern);
    assert.equal(run.calls.length, 0, "an invalid theme never reaches the app");
  }
  const builtIn = context(["set", "slate"], { "theme.set": { colorTheme: "slate", slotOverrides: false } });
  assert.equal(await runThemeCommand(builtIn.context), 0);
  assert.deepEqual(builtIn.calls, [{ method: "theme.set", params: { builtIn: "slate" } }]);
});

test("theme show and clear print the state; an app-side save failure is exit 1", async () => {
  const show = context(["show"], { "theme.read": { colorTheme: "custom", customThemeName: "Sea", slotOverrides: true, available: ["odyssey", "custom"] } });
  assert.equal(await runThemeCommand(show.context), 0);
  assert.match(show.stdout(), /Theme: custom \(Sea\)/u);
  assert.match(show.stdout(), /per-appearance theme/u);
  const clear = context(["clear"], { "theme.clear": { colorTheme: "odyssey", slotOverrides: false } });
  assert.equal(await runThemeCommand(clear.context), 0);
  const failed = context(["set", "slate"], { "theme.set": new McpBridgeClientError("internal", "Orvlet could not save the theme setting. Nothing was changed.") });
  assert.equal(await runThemeCommand(failed.context), 1);
  assert.match(failed.stderr(), /Nothing was changed/u);
});

test("open and app refuse over SSH and for a missing folder before contacting the app", async () => {
  for (const mode of ["open", "app"] as const) {
    const ssh = context([dir], {}, { env: { SSH_CONNECTION: "1.2.3.4 22 5.6.7.8 22", ORVLET_MCP_BRIDGE_FILE: join(dir, "bridge.json") } });
    assert.equal(await runOpenCommand(ssh.context, mode), 1);
    assert.match(ssh.stderr(), /SSH session/u);
    const missing = context([join(dir, "missing")], {});
    assert.equal(await runOpenCommand(missing.context, mode), 1);
    assert.match(missing.stderr(), /does not exist/u);
    assert.equal(ssh.calls.length + missing.calls.length, 0);
  }
});

test("open asks the app to show the project; a missing bridge file launches the app only when none is running", async () => {
  const folder = join(dir, "real");
  let launched = 0;
  let running = false;
  const missingFile = join(dir, "no-bridge.json");
  const launch = context(["--bridge-file", missingFile, folder], { "projects.open": { workspace: folder, opened: true } }, {
    isAppRunning: async () => running,
    launchApp: async () => {
      launched += 1;
      await writeFile(missingFile, JSON.stringify({ version: 1, socketPath: join(dir, "x.sock"), token: "t".repeat(40), pid: 1 }));
    },
    waitMs: 1000,
  });
  // The file appears after launch but its socket does not exist: still refused with the bridge message, one launch only.
  assert.equal(await runOpenCommand(launch.context, "open"), 1);
  assert.equal(launched, 1);
  await rm(missingFile);
  running = true;
  const offSwitch = context(["--bridge-file", missingFile, folder], {}, { isAppRunning: async () => true, launchApp: async () => assert.fail("must not launch") });
  assert.equal(await runOpenCommand(offSwitch.context, "open"), 1);
  assert.match(offSwitch.stderr(), /is off\. Turn it on in Settings/u);
  const appNever = context(["--bridge-file", missingFile, folder], {}, { isAppRunning: async () => false, launchApp: async () => assert.fail("app never launches") });
  assert.equal(await runOpenCommand(appNever.context, "app"), 1);
  assert.match(appNever.stderr(), /not running/u);
});

test("app adds a missing project only after confirmation, then opens a new-task draft", async () => {
  const bridge = join(dir, "live-bridge.json");
  const fresh = join(dir, "fresh");
  await mkdir(fresh);
  // Stand-in for a running app: the bridge file only needs to be a readable regular file with a socket path that
  // exists, which `readMcpBridgeFile` checks; the call itself is the fake.
  const { createServer } = await import("node:net");
  const socketPath = join(dir, "live.sock");
  const server = createServer();
  await new Promise<void>((resolveListen) => server.listen(socketPath, resolveListen));
  try {
    await writeFile(bridge, JSON.stringify({ version: 1, socketPath, token: "t".repeat(40), pid: process.pid }), { mode: 0o600 });
    const answers = {
      "workspaces.list": workspaces(),
      "projects.add": (p: { path: string }) => ({ workspace: p.path, name: "fresh", added: true }),
      "projects.open": (p: { path: string }) => ({ workspace: p.path, opened: true }),
    };
    const declined = context(["--bridge-file", bridge, fresh], answers);
    assert.equal(await runOpenCommand(declined.context, "app"), 1, "no terminal and no --yes: nothing is added");
    assert.deepEqual(declined.calls.map((c) => c.method), ["workspaces.list"]);
    const yes = context(["--bridge-file", bridge, fresh, "--yes"], answers);
    assert.equal(await runOpenCommand(yes.context, "app"), 0);
    assert.deepEqual(yes.calls.map((c) => c.method), ["workspaces.list", "projects.add", "projects.open"]);
    assert.deepEqual(yes.calls[2]!.params, { path: fresh, newTask: true });
    const known = context(["--bridge-file", bridge, fresh], { ...answers, "workspaces.list": workspaces([fresh]) });
    assert.equal(await runOpenCommand(known.context, "app"), 0);
    assert.deepEqual(known.calls.map((c) => c.method), ["workspaces.list", "projects.open"], "a known project is not added again");
    const open = context(["--bridge-file", bridge, join(fresh)], answers);
    assert.equal(await runOpenCommand(open.context, "open"), 0);
    assert.deepEqual(open.calls.map((c) => c.method), ["projects.open"]);
    assert.deepEqual(open.calls[0]!.params, { path: fresh });
  } finally {
    server.close();
  }
});
