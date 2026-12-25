// First-party zero-dependency ripgrep-CLI-compatible fallback engine (specs/native-dependency-diet-and-license-reduction.md).
// Replaces ripgrep@0.3.1 WASM npm package and closes the ripgrep WASM strict-audit blocker.
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { RipgrepBufferedResult } from "./text-search-types.js";

interface ParsedArgs {
  pattern: string;
  targets: string[];
  includeGlobs: string[];
  excludeGlobs: string[];
  jsonMode: boolean;
  countMode: boolean;
  ignoreCase: boolean;
  multiline: boolean;
  multilineDotall: boolean;
  onlyMatching: boolean;
  hidden: boolean;
  showVersion: boolean;
  beforeContext: number;
  afterContext: number;
  maxColumns: number;
}

function parseRgArgs(args: readonly string[]): ParsedArgs {
  const opts: ParsedArgs = {
    pattern: "",
    targets: [],
    includeGlobs: [],
    excludeGlobs: [],
    jsonMode: false,
    countMode: false,
    ignoreCase: false,
    multiline: false,
    multilineDotall: false,
    onlyMatching: false,
    hidden: false,
    showVersion: false,
    beforeContext: 0,
    afterContext: 0,
    maxColumns: 0,
  };
  let afterDD = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!afterDD) {
      if (arg === "--") { afterDD = true; continue; }
      if (arg === "--version" || arg === "-V") { opts.showVersion = true; continue; }
      if (arg === "--json") { opts.jsonMode = true; continue; }
      if (arg === "-c" || arg === "--count") { opts.countMode = true; continue; }
      if (arg === "-i" || arg === "--ignore-case") { opts.ignoreCase = true; continue; }
      if (arg === "-U" || arg === "--multiline") { opts.multiline = true; continue; }
      if (arg === "--multiline-dotall") { opts.multilineDotall = true; continue; }
      if (arg === "--only-matching" || arg === "-o") { opts.onlyMatching = true; continue; }
      if (arg === "--hidden") { opts.hidden = true; continue; }
      if (arg === "--no-config" || arg === "--no-heading" || arg === "--with-filename") continue;
      if (arg === "--color" && i + 1 < args.length) { i += 1; continue; }
      if (arg === "--max-columns" && i + 1 < args.length) { opts.maxColumns = Number(args[++i]) || 0; continue; }
      if (arg === "-C" && i + 1 < args.length) {
        const c = Number(args[++i]) || 0;
        opts.beforeContext = c;
        opts.afterContext = c;
        continue;
      }
      if (arg === "-B" && i + 1 < args.length) { opts.beforeContext = Number(args[++i]) || 0; continue; }
      if (arg === "-A" && i + 1 < args.length) { opts.afterContext = Number(args[++i]) || 0; continue; }
      if ((arg === "--glob" || arg === "-g") && i + 1 < args.length) {
        const g = args[++i]!;
        if (g.startsWith("!")) opts.excludeGlobs.push(g.slice(1));
        else opts.includeGlobs.push(g);
        continue;
      }
      if ((arg === "-e" || arg === "--regexp") && i + 1 < args.length) {
        opts.pattern = args[++i]!;
        continue;
      }
    }
    if (!opts.pattern && !afterDD) opts.pattern = arg;
    else opts.targets.push(arg);
  }
  return opts;
}

function globToRegex(glob: string): RegExp {
  let g = glob.replace(/^\*\*\//u, "");
  // Expand simple {a,b} braces
  g = g.replace(/\{([^{}]+)\}/gu, (_m, body: string) => `(?:${body.split(",").map((s) => s.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|")})`);
  let out = "^";
  for (let i = 0; i < g.length; i += 1) {
    const ch = g[i]!;
    if (ch === "*" && g[i + 1] === "*") {
      out += ".*";
      i += 1;
      if (g[i + 1] === "/") i += 1;
    } else if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else if ("\\^$.|+[]".includes(ch)) out += `\\${ch}`;
    else out += ch;
  }
  out += "$";
  return new RegExp(out, "u");
}

function matchesGlob(pattern: string, relPath: string, name: string): boolean {
  const norm = pattern.replace(/^\*\*\//u, "");
  if (norm.endsWith("/**")) {
    const prefix = norm.slice(0, -3);
    if (relPath === prefix || relPath.startsWith(`${prefix}/`) || relPath.includes(`/${prefix}/`)) return true;
  }
  const re = globToRegex(norm);
  return norm.includes("/") ? re.test(relPath) : re.test(name);
}

async function loadGitIgnore(dir: string): Promise<string[]> {
  try {
    const raw = await readFile(join(dir, ".gitignore"), "utf8");
    return raw
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("#") && !l.startsWith("!"))
      .map((l) => l.replace(/^\/+/u, "").replace(/\/+$/u, ""));
  } catch {
    return [];
  }
}

async function walkFiles(
  rootDir: string,
  relDir: string,
  opts: ParsedArgs,
  inheritedIgnore: string[],
  out: string[],
): Promise<void> {
  const fullDir = relDir ? join(rootDir, relDir) : rootDir;
  const rules = [...inheritedIgnore, ...(await loadGitIgnore(fullDir))];
  let entries;
  try {
    entries = await readdir(fullDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (!opts.hidden && ent.name.startsWith(".")) continue;
    const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
    const full = join(fullDir, ent.name);
    let lst;
    try {
      lst = await lstat(full);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink()) continue;
    if (opts.excludeGlobs.some((g) => matchesGlob(g, rel, ent.name))) continue;
    if (rules.some((g) => matchesGlob(g, rel, ent.name))) continue;
    if (lst.isDirectory()) {
      await walkFiles(rootDir, rel, opts, rules, out);
    } else if (lst.isFile()) {
      if (opts.includeGlobs.length > 0 && !opts.includeGlobs.some((g) => matchesGlob(g, rel, ent.name))) continue;
      out.push(rel);
    }
  }
}

export async function ripgrep(
  args: readonly string[],
  options: { preopens?: Record<string, string> } = {},
): Promise<RipgrepBufferedResult> {
  const opts = parseRgArgs(args);
  if (opts.showVersion) {
    return { code: 0, stdout: "orvlet-search-fallback 1.0.0 (first-party)\n", stderr: "" };
  }
  if (!opts.pattern) {
    return { code: 2, stdout: "", stderr: "error: empty search pattern\n" };
  }
  let regex: RegExp;
  try {
    const flags = `${opts.ignoreCase ? "i" : ""}${opts.multiline && opts.multilineDotall ? "s" : ""}gu`;
    regex = new RegExp(opts.pattern, flags);
  } catch (err) {
    return { code: 2, stdout: "", stderr: `regex parse error: ${err instanceof Error ? err.message : String(err)}\n` };
  }

  const cwd = options.preopens?.["."] ?? process.cwd();
  const targets = opts.targets.length > 0 ? opts.targets : ["."];
  const files: Array<{ display: string; full: string }> = [];
  for (const target of targets) {
    const fullTarget = resolve(cwd, target);
    let st;
    try {
      st = await stat(fullTarget);
    } catch {
      return { code: 2, stdout: "", stderr: `${target}: No such file or directory\n` };
    }
    if (st.isFile()) {
      files.push({ display: target, full: fullTarget });
    } else if (st.isDirectory()) {
      const rels: string[] = [];
      await walkFiles(fullTarget, "", opts, [], rels);
      for (const rel of rels) {
        files.push({ display: target === "." ? `./${rel}` : `${target}/${rel}`, full: join(fullTarget, rel) });
      }
    }
  }

  const outLines: string[] = [];
  let totalMatches = 0;

  for (const file of files) {
    let buf: Buffer;
    try {
      buf = await readFile(file.full);
    } catch {
      continue;
    }
    if (buf.subarray(0, Math.min(buf.length, 8192)).includes(0)) continue;
    const text = buf.toString("utf8");
    if (opts.multiline) {
      regex.lastIndex = 0;
      const matches: Array<{ text: string; index: number }> = [];
      let m: RegExpExecArray | null;
      while ((m = regex.exec(text)) !== null) {
        matches.push({ text: m[0]!, index: m.index });
        if (m[0]!.length === 0) regex.lastIndex += 1;
      }
      if (matches.length === 0) continue;
      totalMatches += matches.length;
      if (opts.countMode) {
        outLines.push(`${file.display}:${matches.length}`);
        continue;
      }
      for (const hit of matches) {
        const lineNumber = text.slice(0, hit.index).split("\n").length;
        const lineStart = hit.index === 0 ? 0 : text.lastIndexOf("\n", hit.index - 1) + 1;
        const matchEnd = hit.index + hit.text.length;
        const lineEnd =
          hit.text.length > 0 && hit.text.endsWith("\n")
            ? matchEnd
            : (() => {
                const nl = text.indexOf("\n", matchEnd);
                return nl === -1 ? text.length : nl + 1;
              })();
        const rawSpan = text.slice(lineStart, lineEnd);
        const lineText = rawSpan.endsWith("\n") ? rawSpan : `${rawSpan}\n`;
        outLines.push(
          JSON.stringify({
            type: "match",
            data: {
              path: { text: file.display },
              lines: { text: lineText },
              line_number: lineNumber,
              submatches: [{ match: { text: hit.text } }],
            },
          }),
        );
      }
      continue;
    }

    const rawLines = text.split("\n");
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();
    const matched = new Map<number, string[]>();
    for (let i = 0; i < rawLines.length; i += 1) {
      const line = rawLines[i]!;
      if (opts.maxColumns > 0 && line.length > opts.maxColumns) continue;
      regex.lastIndex = 0;
      const subs: string[] = [];
      let m: RegExpExecArray | null;
      while ((m = regex.exec(line)) !== null) {
        subs.push(m[0]!);
        if (m[0]!.length === 0) regex.lastIndex += 1;
      }
      if (subs.length > 0) matched.set(i, subs);
    }
    if (matched.size === 0) continue;
    totalMatches += matched.size;
    if (opts.countMode) {
      outLines.push(`${file.display}:${matched.size}`);
      continue;
    }
    const emitContext = new Set<number>();
    if (opts.beforeContext > 0 || opts.afterContext > 0) {
      for (const idx of matched.keys()) {
        for (let k = Math.max(0, idx - opts.beforeContext); k <= Math.min(rawLines.length - 1, idx + opts.afterContext); k += 1) {
          if (!matched.has(k)) emitContext.add(k);
        }
      }
    }
    for (let i = 0; i < rawLines.length; i += 1) {
      const subs = matched.get(i);
      if (subs) {
        outLines.push(
          JSON.stringify({
            type: "match",
            data: {
              path: { text: file.display },
              lines: { text: `${rawLines[i]!}\n` },
              line_number: i + 1,
              submatches: subs.map((s) => ({ match: { text: s } })),
            },
          }),
        );
      } else if (emitContext.has(i)) {
        outLines.push(
          JSON.stringify({
            type: "context",
            data: {
              path: { text: file.display },
              lines: { text: `${rawLines[i]!}\n` },
              line_number: i + 1,
            },
          }),
        );
      }
    }
  }

  return {
    code: totalMatches > 0 ? 0 : 1,
    stdout: outLines.length > 0 ? `${outLines.join("\n")}\n` : "",
    stderr: "",
  };
}

export { basename };
