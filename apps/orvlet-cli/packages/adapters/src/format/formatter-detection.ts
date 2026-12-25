// Formatter detection for "Format after edits" (specs/auto-format.md "Detection").
// Only checks that files exist and that programs are executable; never runs a package manager.

import { constants as fsConstants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import type { FormatterCommand } from "@orvlet/contracts";

export const AUTO_FORMAT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const CACHE_TTL_MS = 30_000;
const MAX_CONFIG_READ_BYTES = 1024 * 1024;

const JS_FAMILY = [".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".mts", ".cts"];
const BIOME_EXTENSIONS = new Set([...JS_FAMILY, ".json", ".jsonc", ".css", ".graphql"]);
const PRETTIER_EXTENSIONS = new Set([
  ...JS_FAMILY,
  ".json",
  ".jsonc",
  ".json5",
  ".css",
  ".scss",
  ".less",
  ".html",
  ".vue",
  ".svelte",
  ".md",
  ".mdx",
  ".yaml",
  ".yml",
  ".graphql",
  ".gql",
  ".hbs",
]);
const PYTHON_EXTENSIONS = new Set([".py", ".pyi"]);
const CLANG_EXTENSIONS = new Set([".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh", ".m", ".mm"]);

const PRETTIER_CONFIGS = [
  ".prettierrc",
  ...["json", "json5", "yaml", "yml", "toml", "js", "cjs", "mjs", "ts", "cts", "mts"].map((ext) => `.prettierrc.${ext}`),
  ...["js", "cjs", "mjs", "ts", "cts", "mts"].map((ext) => `prettier.config.${ext}`),
];

export interface FormatterDetectionOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  now?: () => number;
}

interface Detector {
  name: string;
  extensions: ReadonlySet<string>;
  detect(context: DetectionContext): Promise<FormatterCommand | undefined>;
}

interface DetectionContext {
  root: string;
  file: string;
  fileDir: string;
  /** Folders from the file's folder up to the workspace root, nearest first. */
  folders: string[];
  searchPath: string[];
}

const DETECTORS: Detector[] = [
  {
    name: "Biome",
    extensions: BIOME_EXTENSIONS,
    async detect(context) {
      if (!(await findConfig(context.folders, ["biome.json", "biome.jsonc"]))) return undefined;
      const program = await findNodeBin(context.folders, "biome");
      return program ? command("Biome", program, ["format", "--write", context.file], context.root) : undefined;
    },
  },
  {
    name: "Prettier",
    extensions: PRETTIER_EXTENSIONS,
    async detect(context) {
      const configured =
        (await findConfig(context.folders, PRETTIER_CONFIGS)) ||
        (await findInFiles(context.folders, "package.json", (text) => hasPackageJsonKey(text, "prettier")));
      if (!configured) return undefined;
      const program = await findNodeBin(context.folders, "prettier");
      return program ? command("Prettier", program, ["--write", context.file], context.root) : undefined;
    },
  },
  {
    name: "Ruff",
    extensions: PYTHON_EXTENSIONS,
    async detect(context) {
      const configured =
        (await findConfig(context.folders, ["ruff.toml", ".ruff.toml"])) ||
        (await findInFiles(context.folders, "pyproject.toml", (text) => text.includes("[tool.ruff")));
      if (!configured) return undefined;
      const program = await findPythonTool(context, "ruff");
      return program ? command("Ruff", program, ["format", context.file], context.root) : undefined;
    },
  },
  {
    name: "Black",
    extensions: PYTHON_EXTENSIONS,
    async detect(context) {
      if (!(await findInFiles(context.folders, "pyproject.toml", (text) => text.includes("[tool.black")))) {
        return undefined;
      }
      const program = await findPythonTool(context, "black");
      return program ? command("Black", program, ["-q", context.file], context.root) : undefined;
    },
  },
  {
    name: "gofmt",
    extensions: new Set([".go"]),
    async detect(context) {
      if (!(await findConfig(context.folders, ["go.mod"]))) return undefined;
      const program = await findOnPath(context.searchPath, "gofmt");
      return program ? command("gofmt", program, ["-w", context.file], context.root) : undefined;
    },
  },
  {
    name: "rustfmt",
    extensions: new Set([".rs"]),
    async detect(context) {
      const config = await findConfig(context.folders, ["rustfmt.toml", ".rustfmt.toml", "Cargo.toml"]);
      if (!config) return undefined;
      const program = await findOnPath(context.searchPath, "rustfmt");
      if (!program) return undefined;
      const edition = await cargoEdition(context.folders);
      return command(
        "rustfmt",
        program,
        [...(edition ? ["--edition", edition] : []), context.file],
        context.root,
      );
    },
  },
  {
    name: "swift-format",
    extensions: new Set([".swift"]),
    async detect(context) {
      if (!(await findConfig(context.folders, [".swift-format"]))) return undefined;
      const program = await findOnPath(context.searchPath, "swift-format");
      return program
        ? command("swift-format", program, ["format", "--in-place", context.file], context.root)
        : undefined;
    },
  },
  {
    name: "clang-format",
    extensions: CLANG_EXTENSIONS,
    async detect(context) {
      if (!(await findConfig(context.folders, [".clang-format", "_clang-format"]))) return undefined;
      const program = await findOnPath(context.searchPath, "clang-format");
      return program
        ? command("clang-format", program, ["-i", "--style=file", context.file], context.root)
        : undefined;
    },
  },
];

export class FormatterDetector {
  private readonly cache = new Map<string, { at: number; result: FormatterCommand | undefined }>();
  private readonly env: NodeJS.ProcessEnv;
  private readonly homeDir: string;
  private readonly now: () => number;

  constructor(options: FormatterDetectionOptions = {}) {
    this.env = options.env ?? process.env;
    this.homeDir = options.homeDir ?? (this.env.HOME?.trim() || homedir());
    this.now = options.now ?? Date.now;
  }

  async resolve(workspaceRoot: string, filePath: string): Promise<FormatterCommand | undefined> {
    const root = resolve(workspaceRoot);
    const file = isAbsolute(filePath) ? resolve(filePath) : resolve(root, filePath);
    const rel = relative(root, file);
    if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) return undefined;
    const ext = extname(file).toLowerCase();
    if (!DETECTORS.some((detector) => detector.extensions.has(ext))) return undefined;
    try {
      const info = await stat(file);
      if (!info.isFile() || info.size > AUTO_FORMAT_MAX_FILE_BYTES) return undefined;
    } catch {
      return undefined;
    }
    const fileDir = dirname(file);
    const key = `${root}\u0000${fileDir}\u0000${ext}`;
    const cached = this.cache.get(key);
    if (cached && this.now() - cached.at < CACHE_TTL_MS) return withFile(cached.result, file);
    const context: DetectionContext = {
      root,
      file,
      fileDir,
      folders: foldersUpTo(fileDir, root),
      searchPath: this.searchPath(),
    };
    let result: FormatterCommand | undefined;
    for (const detector of DETECTORS) {
      if (!detector.extensions.has(ext)) continue;
      result = await detector.detect(context);
      if (result) break;
    }
    if (this.cache.size > 512) this.cache.clear();
    this.cache.set(key, { at: this.now(), result });
    return result;
  }

  private searchPath(): string[] {
    const fromEnv = (this.env.PATH ?? "").split(delimiter).filter((entry) => entry.length > 0);
    const extra = ["/opt/homebrew/bin", "/usr/local/bin", join(this.homeDir, ".cargo", "bin"), join(this.homeDir, "go", "bin")];
    return [...new Set([...fromEnv, ...extra])];
  }
}

function command(formatter: string, file: string, args: string[], cwd: string): FormatterCommand {
  return { formatter, file, args, cwd };
}

/** A cached command was detected for another file of the same folder and extension. */
function withFile(cached: FormatterCommand | undefined, file: string): FormatterCommand | undefined {
  if (!cached) return undefined;
  const last = cached.args.length - 1;
  return { ...cached, args: cached.args.map((arg, index) => (index === last ? file : arg)) };
}

export function foldersUpTo(start: string, root: string): string[] {
  const folders: string[] = [];
  let current = start;
  for (;;) {
    folders.push(current);
    if (current === root) break;
    const parent = dirname(current);
    if (parent === current) break;
    const rel = relative(root, parent);
    if (rel.startsWith("..") || isAbsolute(rel)) break;
    current = parent;
  }
  return folders;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function findConfig(folders: readonly string[], names: readonly string[]): Promise<string | undefined> {
  for (const folder of folders) {
    for (const name of names) {
      const candidate = join(folder, name);
      if (await exists(candidate)) return candidate;
    }
  }
  return undefined;
}

async function findInFiles(
  folders: readonly string[],
  name: string,
  test: (text: string) => boolean,
): Promise<boolean> {
  for (const folder of folders) {
    const candidate = join(folder, name);
    try {
      const info = await stat(candidate);
      if (!info.isFile() || info.size > MAX_CONFIG_READ_BYTES) continue;
      if (test(await readFile(candidate, "utf8"))) return true;
    } catch {
      // Not present.
    }
  }
  return false;
}

function hasPackageJsonKey(text: string, key: string): boolean {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    return typeof parsed === "object" && parsed !== null && parsed[key] !== undefined;
  } catch {
    return false;
  }
}

async function findNodeBin(folders: readonly string[], name: string): Promise<string | undefined> {
  for (const folder of folders) {
    const candidate = join(folder, "node_modules", ".bin", name);
    if (await isExecutable(candidate)) return candidate;
  }
  return undefined;
}

async function findPythonTool(context: DetectionContext, name: string): Promise<string | undefined> {
  for (const venv of [".venv", "venv"]) {
    const candidate = join(context.root, venv, "bin", name);
    if (await isExecutable(candidate)) return candidate;
  }
  return findOnPath(context.searchPath, name);
}

async function findOnPath(searchPath: readonly string[], name: string): Promise<string | undefined> {
  for (const folder of searchPath) {
    if (!isAbsolute(folder)) continue;
    const candidate = join(folder, name);
    if (await isExecutable(candidate)) return candidate;
  }
  return undefined;
}

async function cargoEdition(folders: readonly string[]): Promise<string | undefined> {
  for (const folder of folders) {
    try {
      const text = await readFile(join(folder, "Cargo.toml"), "utf8");
      const match = /^\s*edition\s*=\s*"(\d{4})"/mu.exec(text);
      return match?.[1];
    } catch {
      // Not present here.
    }
  }
  return undefined;
}
