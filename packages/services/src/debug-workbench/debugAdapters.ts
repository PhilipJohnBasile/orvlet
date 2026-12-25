// Debug adapters the workbench can use (specs/debug-workbench.md, "Adapters"). Detection only
// checks what is installed; it never runs a package manager or touches the network.
import { execFile } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { extname } from "node:path";
import type { DebugAdapterInfo, DebugAdapterName } from "@orvlet/shared/debug-workbench";
import { ExecutableLocator } from "@orvlet/shared/language-servers-node";

const DEBUGPY_PROBE = "import importlib.util,sys; sys.exit(0 if importlib.util.find_spec('debugpy') else 3)";
const DEBUGPY_PROBE_TIMEOUT_MS = 3_000;
const MAC_DEVELOPER_PYTHONS = ["/Library/Developer/CommandLineTools/usr/bin/python3", "/Applications/Xcode.app/Contents/Developer/usr/bin/python3"];
const BASE_DIRECTORIES = ["/opt/homebrew/bin", "/usr/local/bin"];
const LLDB_DIRECTORIES = [
  "/Applications/Xcode.app/Contents/Developer/usr/bin",
  "/Library/Developer/CommandLineTools/usr/bin",
  "/opt/homebrew/opt/llvm/bin",
  "/usr/local/opt/llvm/bin",
];

export interface DetectedAdapter {
  info: DebugAdapterInfo;
  /** `node` for the built-in adapter; the adapter executable otherwise. */
  executable: string;
  args: readonly string[];
  env?: Record<string, string>;
  launchDefaults?: Record<string, unknown>;
}

export interface AdapterDetectionOptions {
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Replaces the extra search directories (tests). */
  searchDirectories?: readonly string[];
  probeDebugpy?: (python: string) => Promise<boolean>;
}

const NODE_EXTENSIONS = [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts"];
const PYTHON_EXTENSIONS = [".py", ".pyw"];
const NATIVE_EXTENSIONS = [".c", ".cc", ".cpp", ".cxx", ".m", ".mm", ".swift", ".rs", ".out"];

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function probeDebugpy(python: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(python, ["-c", DEBUGPY_PROBE], { timeout: DEBUGPY_PROBE_TIMEOUT_MS, windowsHide: true, env }, (error) => resolve(error === null));
  });
}

/** `node` for the built-in adapter and the Test Explorer's runner. */
export async function findNodeExecutable(env: NodeJS.ProcessEnv, searchDirectories?: readonly string[]): Promise<string | undefined> {
  return new ExecutableLocator(env, searchDirectories ?? BASE_DIRECTORIES).find("node");
}

export async function detectDebugAdapters(options: AdapterDetectionOptions): Promise<DetectedAdapter[]> {
  const base = options.searchDirectories ?? BASE_DIRECTORIES;
  const locator = new ExecutableLocator(options.env, base);
  const found: DetectedAdapter[] = [];
  const node = await locator.find("node");
  if (node) {
    found.push({
      info: { name: "node", label: "Node.js (built-in)", extensions: NODE_EXTENSIONS, attach: ["port", "pid"] },
      executable: node,
      args: [],
    });
  }
  const probe = options.probeDebugpy ?? ((python: string) => probeDebugpy(python, options.env));
  for (const name of ["python3", "python"]) {
    const python = await locator.find(name);
    if (!python) continue;
    // The macOS stub opens the "install developer tools" dialog when no toolchain is present.
    if ((options.platform ?? process.platform) === "darwin" && python === "/usr/bin/python3") {
      const toolchain = await Promise.all(MAC_DEVELOPER_PYTHONS.map(isExecutable));
      if (!toolchain.some(Boolean)) continue;
    }
    if (!(await probe(python))) continue;
    found.push({
      info: { name: "debugpy", label: "Python (debugpy)", extensions: PYTHON_EXTENSIONS, attach: ["port", "pid"] },
      executable: python,
      args: ["-m", "debugpy.adapter"],
      env: { PYDEVD_DISABLE_FILE_VALIDATION: "1" },
      launchDefaults: { console: "internalConsole", justMyCode: true, python },
    });
    break;
  }
  const lldbLocator = new ExecutableLocator(options.env, options.searchDirectories ?? [...base, ...LLDB_DIRECTORIES]);
  const lldb = (await lldbLocator.find("lldb-dap")) ?? (await lldbLocator.find("lldb-vscode"));
  if (lldb) {
    found.push({
      info: { name: "lldb-dap", label: "Native (lldb-dap)", extensions: NATIVE_EXTENSIONS, attach: ["pid", "port"] },
      executable: lldb,
      args: [],
    });
  }
  return found;
}

/** The adapter for a program: explicit choice, else by extension, else lldb-dap for no extension. */
export function selectAdapter(adapters: readonly DetectedAdapter[], program: string, explicit?: DebugAdapterName): DetectedAdapter {
  if (explicit) {
    const chosen = adapters.find((adapter) => adapter.info.name === explicit);
    if (!chosen) throw new Error(`The ${explicit} debugger was not found on this Mac.`);
    return chosen;
  }
  const extension = extname(program).toLowerCase();
  const byExtension = adapters.find((adapter) => extension && adapter.info.extensions.includes(extension));
  if (byExtension) return byExtension;
  if (!extension) {
    const native = adapters.find((adapter) => adapter.info.name === "lldb-dap");
    if (native) return native;
  }
  throw new Error(
    adapters.length === 0
      ? "No debugger was found on this Mac. Install Node.js, debugpy or lldb-dap (Xcode) to debug programs."
      : `No installed debugger handles ${extension || "this program"}. Choose a debugger explicitly.`,
  );
}
