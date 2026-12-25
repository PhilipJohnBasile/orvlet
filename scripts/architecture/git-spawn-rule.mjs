// The `git-spawn` rule (specs/git-hardening.md, "Enforcement"): every Git process Orvlet starts goes
// through the hardened helper. A process spawn or an execution-port command whose target is the
// literal `git`, a constant bound to "git", or ORVLET_GIT_BINARY fails outside the helper and the
// exceptions listed with a written reason under `gitSpawn.exceptions` in architecture-policy.yaml.
import { promises as fs } from "node:fs";
import path from "node:path";
import { posix } from "./policy.mjs";

const SOURCE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs)$/u;
const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", "out", "coverage", ".git", ".build", "test", "tests", "__tests__"]);
const SPAWN_CALL = String.raw`\b(?:spawn|spawnSync|execFile|execFileSync|execFileAsync|exec|execSync|execa|fork)\s*\(\s*`;
/** `"git"` or a path to it (`"/usr/bin/git"`). */
const QUOTED_GIT = String.raw`(["'\x60])(?:[^"'\x60\s]*/)?git\1`;
/**
 * A shell command line (after its opening quote) that runs Git: at the start, or after `&&`, `||`,
 * `;`, `|`, each optionally through `env [options] [NAME=value …]`.
 */
const SHELL_GIT = String.raw`\s*(?:[^"'\x60]*?(?:&&|\|\||[;|]))?\s*(?:(?:\S*/)?env(?:\s+(?:-\S+|[A-Za-z_]\w*=\S*))*\s+)?(?:\S*/)?git\s`;
const SHELLS = String.raw`(?:\S*/)?(?:sh|bash|zsh|dash|ksh)`;

async function walk(directory, files) {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIPPED_DIRECTORIES.has(entry.name)) continue;
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) await walk(target, files);
    else if (entry.isFile() && SOURCE.test(entry.name) && !/\.(?:test|spec)\.[a-z]+$/u.test(entry.name)) files.push(target);
  }
}

async function packageSourceRoots(cwd) {
  const roots = [];
  for (const base of ["packages", "apps/orvlet-cli/packages"]) {
    let entries = [];
    try {
      entries = await fs.readdir(path.join(cwd, base), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) if (entry.isDirectory()) roots.push(path.join(cwd, base, entry.name, "src"));
  }
  return roots;
}

/**
 * Names that can hold Git in this file: a declaration whose initializer mentions a `git` literal or a
 * path to one anywhere (`const bin = process.env.X ?? "git"`, `let tool = opts.tool || "/usr/bin/git"`).
 */
function gitConstants(source) {
  const names = new Set();
  for (const match of source.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=([^;\n]*)/gu)) {
    if (/(["'`])(?:[^"'`\s]*\/)?git\1/u.test(match[2])) names.add(match[1]);
  }
  return names;
}

/** Findings of one file: `{ line, detail }` for every Git spawn it contains. */
export function findGitSpawns(source) {
  const findings = [];
  const names = [...gitConstants(source)].map((name) => name.replace(/\$/gu, "\\$"));
  const identifiers = ["gitBinary", "gitPath", "gitExecutable", "gitCommand", "GIT_BINARY", ...names].join("|");
  const target = `(?:${QUOTED_GIT}|(?:${identifiers})\\b|[^,)]*ORVLET_GIT_BINARY)`;
  const patterns = [
    new RegExp(`${SPAWN_CALL}${target}`, "gu"),
    new RegExp(String.raw`\bfile\s*:\s*${target}`, "gu"),
    /process\.env\.ORVLET_GIT_BINARY/gu,
    // The desktop's guard wrapper takes Git's own argv; only the provider may hand it one.
    /\bguardedGitSpawn\s*\(/gu,
    // A shell command line that runs Git: exec("git status"), execSync(`cd x && git log`), exec("env git …").
    new RegExp(String.raw`${SPAWN_CALL}(["'\x60])${SHELL_GIT}`, "gu"),
    // A shell asked to run Git: spawn("sh", ["-c", "cd x && git status"]), execFile("dash", ["-ec", …]).
    new RegExp(String.raw`${SPAWN_CALL}(["'\x60])${SHELLS}\1\s*,\s*\[[^\]]*?(["'\x60])-\w*c\2\s*,\s*(["'\x60])[^"'\x60]*\bgit\s`, "gu"),
    // `env` running Git: spawn("env", ["GIT_DIR=x", "git", …]), execFile("/usr/bin/env", ["-i", "git"]).
    new RegExp(String.raw`${SPAWN_CALL}(["'\x60])(?:\S*/)?env\1\s*,\s*\[[^\]]*?(["'\x60])(?:[^"'\x60\s]*/)?git\2`, "gu"),
  ];
  // A file that starts processes and builds an argv whose program is Git (`["git", "status"]`).
  if (/child_process|\bexeca\b|executionPort|\.run\(\s*\{/u.test(source)) {
    patterns.push(/\[\s*(["'`])(?:[^"'`\s]*\/)?git\1\s*,/gu);
  }
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const line = source.slice(0, match.index).split("\n").length;
      const text = source.split("\n")[line - 1].trim();
      if (text.startsWith("//") || text.startsWith("*")) continue;
      findings.push({ line, detail: match[0].replace(/\s+/gu, " ").slice(0, 80) });
    }
  }
  return findings;
}

/** Runs the rule over every package source root; exceptions need a path and a reason. */
export async function gitSpawnViolations({ cwd, policy, violation }) {
  const config = policy.gitSpawn ?? { helper: [], exceptions: [] };
  const allowed = new Map();
  for (const item of [...(config.helper ?? []).map((entry) => ({ path: entry, reason: "the hardened Git helper" })), ...(config.exceptions ?? [])]) {
    if (!item?.path || !item?.reason?.trim()) throw new Error("architecture-policy.yaml gitSpawn entries need a path and a reason");
    allowed.set(posix(item.path), item.reason);
  }
  const files = [];
  for (const root of await packageSourceRoots(cwd)) await walk(root, files);
  const violations = [];
  for (const file of files) {
    const relative = posix(path.relative(cwd, file));
    if ([...allowed.keys()].some((entry) => relative === entry || relative.startsWith(`${entry.replace(/\/$/u, "")}/`))) continue;
    const source = await fs.readFile(file, "utf8");
    if (!/\bgit\b|ORVLET_GIT_BINARY/u.test(source)) continue;
    for (const finding of findGitSpawns(source)) {
      violations.push(
        violation({
          rule: "git-spawn",
          file,
          detail: `${finding.line}:${finding.detail}`,
          message: `line ${finding.line} starts Git outside the hardened helper (specs/git-hardening.md): use @orvlet/shared/node/hardened-git or GitCommandProvider`,
          global: true,
        }),
      );
    }
  }
  return violations;
}
