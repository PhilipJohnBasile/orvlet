// Debug adapter table: detection only, nothing is ever installed (specs/debugging.md "Adapters").

import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join } from "node:path";
import type { DebugAdapterInfo } from "@orvlet/contracts";
import { ExecutableLocator } from "../lsp/builtin-servers.js";
import type { DapAdapterEntry, DapConfigLayer } from "./config.js";

/** How attach arguments are built; user adapters without a built-in name use `generic`. */
export type DapAdapterKind = "debugpy" | "lldb" | "dlv" | "js-debug" | "generic";

export interface DapAdapterSpec {
  name: string;
  kind: DapAdapterKind;
  source: "builtin" | "user";
  /** Resolved executable path. */
  command: string;
  args: string[];
  transport: "stdio" | "tcp";
  env: Record<string, string>;
  extensions: string[];
  acceptsDirectory: boolean;
  /** Launches native executables (files without a known source extension). */
  native: boolean;
  launchDefaults: Record<string, unknown>;
  attachDefaults: Record<string, unknown>;
}

export interface DapDetectionResult {
  adapters: DapAdapterSpec[];
  warnings: string[];
}

export const DEBUGPY_PROBE_TIMEOUT_MS = 3_000;
const DEBUGPY_PROBE = "import importlib.util,sys; sys.exit(0 if importlib.util.find_spec('debugpy') else 3)";
const MAC_DEVELOPER_PYTHONS = [
  "/Library/Developer/CommandLineTools/usr/bin/python3",
  "/Applications/Xcode.app/Contents/Developer/usr/bin/python3",
];
const LLDB_DIRECTORIES = [
  "/Applications/Xcode.app/Contents/Developer/usr/bin",
  "/Library/Developer/CommandLineTools/usr/bin",
  "/opt/homebrew/opt/llvm/bin",
  "/usr/local/opt/llvm/bin",
];

export interface DapDetectionOptions {
  env: NodeJS.ProcessEnv;
  /** Replaces every extra search directory (tests). */
  searchDirectories?: readonly string[];
  /** Replaces the js-debug script locations (tests). */
  jsDebugScripts?: readonly string[];
  platform?: NodeJS.Platform;
  probeDebugpy?: (python: string) => Promise<boolean>;
}

/** Built-in adapters that are installed on this machine. */
export async function detectBuiltinAdapters(options: DapDetectionOptions): Promise<DapAdapterSpec[]> {
  const home = homedir();
  const base = options.searchDirectories ?? ["/opt/homebrew/bin", "/usr/local/bin", join(home, "go", "bin")];
  const locator = new ExecutableLocator(options.env, base);
  const lldbLocator = new ExecutableLocator(options.env, options.searchDirectories ?? [...base, ...LLDB_DIRECTORIES]);
  const found: DapAdapterSpec[] = [];

  const python = await findPython(locator, options);
  if (python) {
    found.push(
      builtin("debugpy", "debugpy", python, ["-m", "debugpy.adapter"], "stdio", {
        extensions: [".py", ".pyw"],
        env: { PYDEVD_DISABLE_FILE_VALIDATION: "1" },
        launchDefaults: { console: "internalConsole", justMyCode: true, python },
      }),
    );
  }
  const lldb = (await lldbLocator.find("lldb-dap")) ?? (await lldbLocator.find("lldb-vscode"));
  if (lldb) {
    found.push(
      builtin("lldb-dap", "lldb", lldb, [], "stdio", {
        extensions: [".c", ".cc", ".cpp", ".cxx", ".m", ".mm", ".swift", ".rs", ".zig", ".out"],
        native: true,
      }),
    );
  }
  const dlv = await locator.find("dlv");
  if (dlv) {
    found.push(
      builtin("dlv", "dlv", dlv, ["dap", "--listen", "127.0.0.1:${port}"], "tcp", {
        extensions: [".go"],
        acceptsDirectory: true,
        launchDefaults: { mode: "debug" },
      }),
    );
  }
  const jsDebug = await findJsDebug(locator, options);
  if (jsDebug) found.push(jsDebug);
  return found;
}

async function findPython(locator: ExecutableLocator, options: DapDetectionOptions): Promise<string | undefined> {
  const probe = options.probeDebugpy ?? ((python: string) => probeDebugpy(python, options.env));
  for (const name of ["python3", "python"]) {
    const path = await locator.find(name);
    if (!path) continue;
    // The macOS stub opens the "install developer tools" dialog when no toolchain is present.
    if ((options.platform ?? process.platform) === "darwin" && path === "/usr/bin/python3") {
      const toolchain = await Promise.all(MAC_DEVELOPER_PYTHONS.map(isExecutable));
      if (!toolchain.some(Boolean)) continue;
    }
    if (await probe(path)) return path;
  }
  return undefined;
}

/** Runs `<python> -c` with a find_spec check; never installs anything. */
export function probeDebugpy(python: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      python,
      ["-c", DEBUGPY_PROBE],
      { timeout: DEBUGPY_PROBE_TIMEOUT_MS, windowsHide: true, env },
      (error) => resolve(error === null),
    );
  });
}

async function findJsDebug(
  locator: ExecutableLocator,
  options: DapDetectionOptions,
): Promise<DapAdapterSpec | undefined> {
  const settings = {
    extensions: [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx"],
    launchDefaults: { type: "pwa-node", console: "internalConsole" },
    attachDefaults: { type: "pwa-node" },
  };
  const wrapper = await locator.find("js-debug-adapter");
  if (wrapper) return builtin("js-debug", "js-debug", wrapper, ["${port}", "127.0.0.1"], "tcp", settings);
  const node = await locator.find("node");
  if (!node) return undefined;
  const home = homedir();
  const scripts = options.jsDebugScripts ?? [
    join(home, ".local", "share", "nvim", "mason", "packages", "js-debug-adapter", "js-debug", "src", "dapDebugServer.js"),
    join(home, ".local", "opt", "js-debug", "src", "dapDebugServer.js"),
  ];
  for (const script of scripts) {
    if (await isFile(script)) {
      return builtin("js-debug", "js-debug", node, [script, "${port}", "127.0.0.1"], "tcp", settings);
    }
  }
  return undefined;
}

function builtin(
  name: string,
  kind: DapAdapterKind,
  command: string,
  args: string[],
  transport: "stdio" | "tcp",
  extra: Partial<Pick<DapAdapterSpec, "extensions" | "acceptsDirectory" | "native" | "launchDefaults" | "attachDefaults" | "env">>,
): DapAdapterSpec {
  return {
    name,
    kind,
    source: "builtin",
    command,
    args,
    transport,
    env: extra.env ?? {},
    extensions: extra.extensions ?? [],
    acceptsDirectory: extra.acceptsDirectory ?? false,
    native: extra.native ?? false,
    launchDefaults: extra.launchDefaults ?? {},
    attachDefaults: extra.attachDefaults ?? {},
  };
}

const BUILTIN_KINDS: Record<string, DapAdapterKind> = {
  debugpy: "debugpy",
  "lldb-dap": "lldb",
  dlv: "dlv",
  "js-debug": "js-debug",
};

/** Applies user (then project) layers to the detected table; resolves configured commands. */
export async function mergeDapLayers(
  detected: readonly DapAdapterSpec[],
  layers: readonly DapConfigLayer[],
  locator: ExecutableLocator,
): Promise<DapDetectionResult> {
  const table = new Map(detected.map((spec) => [spec.name, { ...spec }]));
  const warnings: string[] = [];
  for (const layer of layers) {
    for (const [name, entry] of Object.entries(layer.adapters)) {
      if (entry.disabled === true) {
        table.delete(name);
        continue;
      }
      if (layer.source === "project") continue;
      const merged = await applyUserEntry(name, table.get(name), entry, locator);
      if (typeof merged === "string") warnings.push(merged);
      else table.set(name, merged);
    }
  }
  return { adapters: [...table.values()], warnings };
}

async function applyUserEntry(
  name: string,
  existing: DapAdapterSpec | undefined,
  entry: DapAdapterEntry,
  locator: ExecutableLocator,
): Promise<DapAdapterSpec | string> {
  const commandName = entry.command ?? existing?.command;
  if (!commandName) return `Debug adapter ${name}: "command" is required for a new adapter`;
  const command = entry.command === undefined ? commandName : await locator.find(commandName);
  if (!command) return `Debug adapter ${name}: command ${commandName} was not found`;
  const transport = entry.transport ?? existing?.transport ?? "stdio";
  const args = entry.args ?? existing?.args ?? [];
  if (transport === "tcp" && !args.some((arg) => arg.includes("${port}"))) {
    return `Debug adapter ${name}: a tcp adapter needs \${port} in its arguments`;
  }
  return {
    name,
    kind: existing?.kind ?? BUILTIN_KINDS[name] ?? "generic",
    source: "user",
    command,
    args,
    transport,
    env: { ...existing?.env, ...entry.env },
    extensions: (entry.extensions ?? existing?.extensions ?? []).map((extension) => extension.toLowerCase()),
    acceptsDirectory: entry.acceptsDirectory ?? existing?.acceptsDirectory ?? false,
    native: existing?.native ?? false,
    launchDefaults: { ...existing?.launchDefaults, ...entry.launchDefaults },
    attachDefaults: { ...existing?.attachDefaults, ...entry.attachDefaults },
  };
}

export function toAdapterInfo(spec: DapAdapterSpec): DebugAdapterInfo {
  return { name: spec.name, command: spec.command, transport: spec.transport, source: spec.source };
}

/** Chooses the adapter for a launch target, or explains why none fits. */
export function selectLaunchAdapter(
  adapters: readonly DapAdapterSpec[],
  program: { path: string; kind: "file" | "directory" },
  requested?: string,
): DapAdapterSpec | string {
  if (requested) return findRequested(adapters, requested);
  if (program.kind === "directory") {
    return adapters.find((spec) => spec.acceptsDirectory) ?? `No detected debug adapter can launch a directory. ${listing(adapters)}`;
  }
  const extension = extname(program.path).toLowerCase();
  if (extension) {
    const byExtension = adapters.find((spec) => spec.extensions.includes(extension));
    if (byExtension) return byExtension;
  }
  const native = adapters.find((spec) => spec.native);
  if (native && (!extension || extension === ".out")) return native;
  return `No detected debug adapter handles ${extension || "this program"}. ${listing(adapters)} Pass adapter to choose one.`;
}

export function selectAttachAdapter(adapters: readonly DapAdapterSpec[], requested?: string): DapAdapterSpec | string {
  if (requested) return findRequested(adapters, requested);
  if (adapters.length === 1) return adapters[0]!;
  return `Several debug adapters are available; pass adapter. ${listing(adapters)}`;
}

function findRequested(adapters: readonly DapAdapterSpec[], requested: string): DapAdapterSpec | string {
  return adapters.find((spec) => spec.name === requested) ?? `Debug adapter ${requested} is not available. ${listing(adapters)}`;
}

function listing(adapters: readonly DapAdapterSpec[]): string {
  return adapters.length === 0
    ? "No debug adapter is installed."
    : `Available: ${adapters.map((spec) => spec.name).join(", ")}.`;
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function isFile(path: string): Promise<boolean> {
  if (!isAbsolute(path)) return false;
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
