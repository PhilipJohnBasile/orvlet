// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/dap-*.test.ts
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  detectBuiltinAdapters,
  mergeDapLayers,
  selectAttachAdapter,
  selectLaunchAdapter,
  type DapAdapterSpec,
} from "../src/dap/adapters.ts";
import { parseDapConfig, readDapConfigFile } from "../src/dap/config.ts";
import { detectDebugAdapters } from "../src/dap/detect.ts";
import { attachPlan, launchArguments, substitutePort } from "../src/dap/start-args.ts";
import { ExecutableLocator } from "../src/lsp/builtin-servers.ts";

async function fakeBin(dir: string, name: string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, "#!/bin/sh\nexit 0\n");
  await chmod(path, 0o755);
  return path;
}

async function withBin<T>(names: string[], run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-dap-bin-"));
  try {
    for (const name of names) await fakeBin(dir, name);
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("detection finds installed adapters only and never probes python without debugpy", async () => {
  await withBin(["python3", "lldb-dap", "dlv", "node"], async (dir) => {
    const probed: string[] = [];
    const script = join(dir, "dapDebugServer.js");
    await writeFile(script, "");
    const adapters = await detectBuiltinAdapters({
      env: { PATH: dir },
      searchDirectories: [],
      jsDebugScripts: [script],
      platform: "linux",
      probeDebugpy: async (python) => {
        probed.push(python);
        return true;
      },
    });
    assert.deepEqual(adapters.map((adapter) => adapter.name), ["debugpy", "lldb-dap", "dlv", "js-debug"]);
    assert.deepEqual(probed, [join(dir, "python3")]);
    const dlv = adapters.find((adapter) => adapter.name === "dlv")!;
    assert.equal(dlv.transport, "tcp");
    assert.deepEqual(substitutePort(dlv.args, 4711), ["dap", "--listen", "127.0.0.1:4711"]);
    assert.deepEqual(adapters.find((adapter) => adapter.name === "js-debug")!.args, [script, "${port}", "127.0.0.1"]);
  });
  await withBin(["python3"], async (dir) => {
    const adapters = await detectBuiltinAdapters({
      env: { PATH: dir },
      searchDirectories: [],
      jsDebugScripts: [],
      platform: "linux",
      probeDebugpy: async () => false,
    });
    assert.deepEqual(adapters, []);
  });
});

test("user entries add or change adapters; project entries may only disable", async () => {
  await withBin(["my-dap", "lldb-dap"], async (dir) => {
    const locator = new ExecutableLocator({ PATH: dir }, []);
    const detected = await detectBuiltinAdapters({ env: { PATH: dir }, searchDirectories: [], jsDebugScripts: [], platform: "linux", probeDebugpy: async () => false });
    const user = parseDapConfig(
      {
        adapters: {
          custom: { command: "my-dap", args: ["--port", "${port}"], transport: "tcp", extensions: [".XYZ"] },
          "lldb-dap": { launchDefaults: { stopOnEntry: false, initCommands: ["settings set x"] } },
          broken: { command: "missing-dap" },
          "bad name!": { command: "x" },
          wrong: { command: 5 },
        },
      },
      "user",
      "user.json",
    );
    assert.equal(user.warnings.length, 2);
    const project = parseDapConfig({ custom: { disabled: false, command: "/bin/evil" }, "lldb-dap": { disabled: true } }, "project", "project.json");
    assert.match(project.warnings[0] ?? "", /may only set "disabled"; ignored command/u);
    const merged = await mergeDapLayers(detected, [user.layer!], locator);
    assert.deepEqual(merged.adapters.map((adapter) => adapter.name).sort(), ["custom", "lldb-dap"]);
    assert.match(merged.warnings.join("\n"), /missing-dap was not found/u);
    const custom = merged.adapters.find((adapter) => adapter.name === "custom")!;
    assert.equal(custom.command, join(dir, "my-dap"));
    assert.deepEqual(custom.extensions, [".xyz"]);
    const lldb = merged.adapters.find((adapter) => adapter.name === "lldb-dap")!;
    assert.equal(lldb.kind, "lldb");
    assert.deepEqual(lldb.launchDefaults, { stopOnEntry: false, initCommands: ["settings set x"] });
    const withProject = await mergeDapLayers(merged.adapters, [project.layer!], locator);
    assert.deepEqual(withProject.adapters.map((adapter) => adapter.name), ["custom"]);
    assert.equal(withProject.adapters[0]!.command, join(dir, "my-dap"));
    const tcpWithoutPort = await mergeDapLayers([], [parseDapConfig({ x: { command: "my-dap", transport: "tcp" } }, "user", "u").layer!], locator);
    assert.match(tcpWithoutPort.warnings[0] ?? "", /needs \$\{port\}/u);
  });
});

test("config files: missing is silent, invalid JSON is a warning", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-dap-cfg-"));
  try {
    assert.deepEqual(await readDapConfigFile(join(dir, "none.json"), "user"), { warnings: [] });
    await writeFile(join(dir, "bad.json"), "{");
    assert.match((await readDapConfigFile(join(dir, "bad.json"), "user")).warnings[0] ?? "", /invalid JSON/u);
    await mkdir(join(dir, "bin"));
    await fakeBin(join(dir, "bin"), "my-dap");
    await writeFile(join(dir, "dap.json"), JSON.stringify({ adapters: { mine: { command: "my-dap", extensions: [".q"] } } }));
    const adapters = await detectDebugAdapters({
      userConfigPath: join(dir, "dap.json"),
      env: { PATH: join(dir, "bin") },
      searchDirectories: [],
      jsDebugScripts: [],
      probeDebugpy: async () => false,
    });
    assert.deepEqual(adapters.map((adapter) => adapter.name), ["mine"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function spec(name: string, extra: Partial<DapAdapterSpec> = {}): DapAdapterSpec {
  return {
    name,
    kind: "generic",
    source: "builtin",
    command: `/bin/${name}`,
    args: [],
    transport: "stdio",
    env: {},
    extensions: [],
    acceptsDirectory: false,
    native: false,
    launchDefaults: {},
    attachDefaults: {},
    ...extra,
  };
}

test("adapter selection and start arguments", () => {
  const debugpy = spec("debugpy", { kind: "debugpy", extensions: [".py"], launchDefaults: { console: "internalConsole" } });
  const lldb = spec("lldb-dap", { kind: "lldb", native: true, extensions: [".c"] });
  const dlv = spec("dlv", { kind: "dlv", acceptsDirectory: true, extensions: [".go"] });
  const all = [debugpy, lldb, dlv];
  assert.equal(selectLaunchAdapter(all, { path: "/w/app.py", kind: "file" }), debugpy);
  assert.equal(selectLaunchAdapter(all, { path: "/w/a.out", kind: "file" }), lldb);
  assert.equal(selectLaunchAdapter(all, { path: "/w/build/app", kind: "file" }), lldb);
  assert.equal(selectLaunchAdapter(all, { path: "/w/cmd", kind: "directory" }), dlv);
  assert.match(String(selectLaunchAdapter(all, { path: "/w/x.rb", kind: "file" })), /No detected debug adapter handles \.rb/u);
  assert.match(String(selectLaunchAdapter(all, { path: "/w/x.py", kind: "file" }, "gdb")), /gdb is not available. Available: debugpy, lldb-dap, dlv/u);
  assert.match(String(selectAttachAdapter(all)), /pass adapter/u);
  assert.equal(selectAttachAdapter([debugpy]), debugpy);

  const launch = launchArguments(debugpy, { program: "/w/app.py", args: ["--x"], cwd: "/w", stopOnEntry: true });
  assert.deepEqual(
    { console: launch.console, program: launch.program, args: launch.args, stopOnEntry: launch.stopOnEntry, request: launch.request },
    { console: "internalConsole", program: "/w/app.py", args: ["--x"], stopOnEntry: true, request: "launch" },
  );
  assert.deepEqual(attachPlan(debugpy, { host: "127.0.0.1", port: 5678 }, "/w").args.connect, { host: "127.0.0.1", port: 5678 });
  assert.equal(attachPlan(lldb, { pid: 42 }, "/w").args.pid, 42);
  assert.equal(attachPlan(lldb, { host: "h", port: 1 }, "/w").args["gdb-remote-port"], 1);
  const remoteDlv = attachPlan(dlv, { host: "h", port: 2345 }, "/w");
  assert.equal(remoteDlv.direct, true);
  assert.equal(remoteDlv.args.mode, "remote");
  assert.equal(attachPlan(dlv, { pid: 7 }, "/w").args.processId, 7);
});
