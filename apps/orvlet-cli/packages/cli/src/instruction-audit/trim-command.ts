/** `orvlet instructions trim` (row 1937, specs/instruction-audit.md): propose, show and (after approval) apply. */
import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { lstat, open, opendir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { applyTrims, formatTrimDiff, proposeTrims, type RepoProbe, type TrimProposal } from "./trim.js";

export const INSTRUCTION_TRIM_USAGE = `Usage: orvlet instructions trim [--cwd <directory>] [--json] [--apply [--yes]]
Propose removing content from checked-in AGENTS.md, CLAUDE.md and GEMINI.md that the agent can derive from the project:
directory listings, file maps and library lists that match the project. Shows each edit as a diff and changes nothing by default.
--apply asks before editing each file (needs a terminal; --yes confirms every shown edit without asking). A file that changed since the scan is left alone.
Exit 0: nothing to trim (or edits applied); 2: edits proposed; 1: invalid invocation or unusable root.
`;

const FILE_NAMES = new Set(["AGENTS.md", "CLAUDE.md", "GEMINI.md"]);
const EXCLUDED = new Set(["node_modules", "vendor", "dist", "build", "coverage", "target", ".git"]);
const MAX_FILE_BYTES = 256 * 1024;
const MAX_ENTRIES = 20_000;
const MAX_DEPTH = 8;

const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
};

interface Scan {
  names: Set<string>;
  paths: Set<string>;
  instructionFiles: string[];
  dependencies: Set<string>;
}

async function scanProject(root: string): Promise<Scan> {
  const scan: Scan = { names: new Set(), paths: new Set(), instructionFiles: [], dependencies: new Set() };
  let entries = 0;
  async function walk(directory: string, depth: number): Promise<void> {
    if (depth > MAX_DEPTH) return;
    let handle;
    try {
      handle = await opendir(directory);
    } catch {
      return;
    }
    for await (const entry of handle) {
      if (++entries > MAX_ENTRIES) return;
      if (EXCLUDED.has(entry.name) || /^(?:\.env.*|id_rsa|id_ed25519)$/u.test(entry.name)) continue;
      const full = join(directory, entry.name);
      scan.names.add(entry.name);
      scan.paths.add(relative(root, full).split(sep).join("/"));
      if (entry.isDirectory() && !entry.isSymbolicLink()) await walk(full, depth + 1);
      else if (entry.isFile() && FILE_NAMES.has(entry.name)) scan.instructionFiles.push(full);
    }
  }
  await walk(root, 0);
  try {
    const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as Record<string, unknown>;
    for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
      const value = manifest[field];
      if (value && typeof value === "object") for (const name of Object.keys(value)) scan.dependencies.add(name.toLowerCase());
    }
  } catch {
    // No package.json: library lists are never proposed.
  }
  return scan;
}

async function readStable(path: string, root: string): Promise<{ text: string; sha256: string } | undefined> {
  try {
    const before = await lstat(path);
    if (!before.isFile() || before.nlink !== 1 || before.size > MAX_FILE_BYTES || !inside(root, await realpath(path))) return undefined;
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat();
      if (opened.ino !== before.ino || opened.dev !== before.dev) return undefined;
      const bytes = await handle.readFile();
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (text.includes("\0")) return undefined;
      return { text, sha256: createHash("sha256").update(bytes).digest("hex") };
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

interface FileProposal {
  path: string;
  full: string;
  sha256: string;
  text: string;
  proposals: TrimProposal[];
}

export async function proposeInstructionTrims(directory: string): Promise<{ files: FileProposal[]; skipped: string[] }> {
  const root = await realpath(directory);
  if (!(await lstat(root)).isDirectory()) throw new Error("Trim root must be a directory.");
  const scan = await scanProject(root);
  const files: FileProposal[] = [];
  const skipped: string[] = [];
  for (const full of scan.instructionFiles.toSorted()) {
    const display = relative(root, full).split(sep).join("/");
    const loaded = await readStable(full, root);
    if (!loaded) {
      skipped.push(display);
      continue;
    }
    const folder = dirname(relative(root, full)).split(sep).join("/");
    const probe: RepoProbe = {
      hasName: (name) => scan.names.has(name),
      hasPath: (path) => scan.paths.has(path) || scan.paths.has(folder === "." ? path : `${folder}/${path}`),
      dependencies: scan.dependencies,
    };
    const proposals = proposeTrims(loaded.text, probe);
    if (proposals.length > 0) files.push({ path: display, full, sha256: loaded.sha256, text: loaded.text, proposals });
  }
  return { files, skipped };
}

async function ask(input: NodeJS.ReadableStream, output: NodeJS.WritableStream, question: string): Promise<boolean> {
  output.write(question);
  const reader = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of reader) return /^\s*y(?:es)?\s*$/iu.test(line);
    return false;
  } finally {
    reader.close();
  }
}

async function applyOne(file: FileProposal, root: string): Promise<boolean> {
  const current = await readStable(file.full, root);
  if (!current || current.sha256 !== file.sha256) return false;
  const next = applyTrims(file.text, file.proposals);
  const temporary = join(dirname(file.full), `.${basename(file.full)}.${process.pid}.trim`);
  await writeFile(temporary, next, { mode: (await lstat(file.full)).mode & 0o777, flag: "wx" });
  await rename(temporary, file.full);
  return true;
}

export async function runInstructionTrimCommand(context: {
  argv: readonly string[]; cwd: string; stdin?: NodeJS.ReadableStream; stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream;
}): Promise<number> {
  const flags = context.argv.slice(1);
  const known = new Set(["--json", "--apply", "--yes"]);
  if (flags.some((flag) => !known.has(flag)) || new Set(flags).size !== flags.length || (flags.includes("--yes") && !flags.includes("--apply")) || (flags.includes("--json") && flags.includes("--apply"))) {
    context.stderr.write(INSTRUCTION_TRIM_USAGE);
    return 1;
  }
  let result;
  try {
    result = await proposeInstructionTrims(context.cwd);
  } catch {
    context.stderr.write("Cannot read the selected directory. Check that it exists and is readable.\n");
    return 1;
  }
  const { files, skipped } = result;
  if (flags.includes("--json")) {
    context.stdout.write(`${JSON.stringify({ version: 1, files: files.map((file) => ({ path: file.path, sha256: file.sha256, proposals: file.proposals })), skipped }, null, 2)}\n`);
    return files.length ? 2 : 0;
  }
  if (files.length === 0) {
    context.stdout.write(`Nothing to trim: no instruction file lists content the project already shows.${skipped.length ? ` Skipped ${skipped.length} unreadable file(s).` : ""}\n`);
    return 0;
  }
  for (const file of files) context.stdout.write(`${formatTrimDiff(file.path, file.proposals)}\n\n`);
  if (!flags.includes("--apply")) {
    context.stdout.write(`${files.length} file(s) have edits proposed. Nothing was changed. Run with --apply to approve them file by file.\n`);
    return 2;
  }
  const root = await realpath(context.cwd);
  const interactive = Boolean((context.stdin as { isTTY?: boolean } | undefined)?.isTTY);
  if (!flags.includes("--yes") && !interactive && !context.stdin) {
    context.stderr.write("Approving edits needs a terminal. Review the diff above and run again with --apply --yes to apply them.\n");
    return 2;
  }
  let applied = 0;
  for (const file of files) {
    const approved = flags.includes("--yes") ? true : context.stdin ? await ask(context.stdin, context.stdout, `Apply these edits to ${file.path}? [y/N] `) : false;
    if (!approved) {
      context.stdout.write(`Left ${file.path} unchanged.\n`);
      continue;
    }
    if (await applyOne(file, root)) {
      applied += 1;
      context.stdout.write(`Edited ${file.path}.\n`);
    } else context.stdout.write(`${file.path} changed since it was read; it was left unchanged. Run the command again.\n`);
  }
  return applied > 0 ? 0 : 2;
}
