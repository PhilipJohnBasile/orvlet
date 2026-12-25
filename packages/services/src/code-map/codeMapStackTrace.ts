// Stack-trace frames for task context packets (specs/code-map.md, "Stack traces"): parse a pasted
// Python, Node, Rust or Java trace into (path, line) frames in stack order and match them against the
// indexed workspace files. Pure: no I/O.
//
// Ported to TypeScript from CallSieve `src/query/stacktrace.rs`
// (https://github.com/PhilipJohnBasile/callsieve), MIT License,
// Copyright (c) 2026 Philip John Basile and CallSieve contributors. The full licence text is in
// `third-party/copied-components.json` with this file's record. Changes from the original: `file://`
// URLs and `node:` internals, frames outside the workspace root, library folders, and a report of the
// frames that matched nothing.

export interface StackFrame {
  path: string;
  line?: number;
  /** The trace itself says the frame is runtime or library code (a JDK module, `java.*`). */
  library?: true;
}

export type StackFrameState = "matched" | "outside-workspace" | "unmatched";

export interface ResolvedStackFrame extends StackFrame {
  /** 1-based position in the trace after de-duplication (stack order as pasted). */
  order: number;
  state: StackFrameState;
  /** Index of the matched indexed file. */
  file?: number;
}

/** At most this many frames are parsed from one trace (the rest are counted as truncated). */
export const STACK_TRACE_MAX_FRAMES = 200;

/**
 * Parses an error log into frames, de-duplicated on (path, line) and kept in first-seen order — the
 * order the trace was pasted in, which is the stack order of that runtime (Python prints the most
 * recent call last; Node, Rust and Java print it first).
 */
export function parseStackTrace(text: string): { frames: StackFrame[]; truncated: boolean } {
  const frames: StackFrame[] = [];
  const seen = new Set<string>();
  let truncated = false;
  for (const line of text.split(/\r\n?|\n/u)) {
    for (const frame of parseLine(line)) {
      // `./src/x.rs:3` and `src/x.rs:3` (a Rust panic line and its backtrace frame) are one frame.
      const key = `${normalize(frame.path)}\u0000${frame.line ?? ""}`;
      if (seen.has(key)) continue;
      if (frames.length >= STACK_TRACE_MAX_FRAMES) {
        truncated = true;
        continue;
      }
      seen.add(key);
      frames.push(frame);
    }
  }
  return { frames, truncated };
}

/** Folders that hold installed packages or a toolchain's own sources, never the user's workspace code. */
const LIBRARY_SEGMENT = /(?:^|\/)(?:node_modules|site-packages|dist-packages|\.cargo\/registry|\.rustup|rustc\/[0-9a-f]{8,}|lib\/python\d[^/]*|\.pnpm)(?:\/|$)/u;

/**
 * Resolves frames to indexed files by path suffix (basename for a bare name such as Java's
 * `Bar.java`), preferring the longest shared suffix. A frame is `outside-workspace` when its absolute
 * path is not under the workspace root, or it names a library or runtime-internal location; it is
 * `unmatched` when it should be in the workspace but no indexed file matches.
 */
export function matchStackFrames(frames: readonly StackFrame[], indexedPaths: readonly string[], root: string): ResolvedStackFrame[] {
  const normalizedRoot = normalize(root).replace(/\/+$/u, "");
  const indexed = indexedPaths.map((path) => normalize(path));
  return frames.map((frame, position): ResolvedStackFrame => {
    const order = position + 1;
    let framePath = normalize(frame.path);
    const absolute = framePath.startsWith("/");
    const base = { order, path: frame.path, ...(frame.line !== undefined ? { line: frame.line } : {}) };
    if (frame.library) return { ...base, state: "outside-workspace" };
    if (absolute) {
      if (normalizedRoot && (framePath === normalizedRoot || framePath.startsWith(`${normalizedRoot}/`))) {
        framePath = framePath.slice(normalizedRoot.length + 1);
        const exact = indexed.indexOf(framePath);
        return exact >= 0 ? { ...base, state: "matched", file: exact } : { ...base, state: LIBRARY_SEGMENT.test(framePath) ? "outside-workspace" : "unmatched" };
      }
    }
    if (LIBRARY_SEGMENT.test(framePath)) return { ...base, state: "outside-workspace" };
    const hasDir = framePath.includes("/");
    const frameBase = basename(framePath);
    let best: { score: number; file: number } | undefined;
    indexed.forEach((filePath, file) => {
      const hit = hasDir
        ? framePath === filePath || framePath.endsWith(`/${filePath}`) || filePath.endsWith(`/${framePath}`)
        : basename(filePath) === frameBase;
      if (!hit) return;
      const score = commonSuffixLength(framePath, filePath);
      if (!best || score > best.score) best = { score, file };
    });
    if (best) return { ...base, state: "matched", file: best.file };
    // An absolute path elsewhere on disk (another checkout, the interpreter's own files) is outside
    // this workspace; a relative path that names nothing indexed is reported as unmatched.
    return { ...base, state: absolute ? "outside-workspace" : "unmatched" };
  });
}

function parseLine(line: string): StackFrame[] {
  const python = parsePythonFrame(line);
  if (python) return [python];
  const java = parseJavaFrame(line);
  if (java) return [java];
  return line
    .split(/[\s()[\]'",<>]+/u)
    .map(parsePathToken)
    .filter((frame): frame is StackFrame => frame !== undefined);
}

function parsePythonFrame(line: string): StackFrame | undefined {
  const start = line.indexOf('File "');
  if (start < 0) return undefined;
  const rest = line.slice(start + 'File "'.length);
  const end = rest.indexOf('"');
  if (end < 0) return undefined;
  const path = rest.slice(0, end);
  if (!looksLikeFilePath(path)) return undefined;
  const after = rest.slice(end + 1);
  const match = /line (\d+)/u.exec(after);
  const lineNumber = match ? Number.parseInt(match[1]!, 10) : undefined;
  return { path, ...(lineNumber !== undefined && Number.isSafeInteger(lineNumber) && lineNumber > 0 ? { line: lineNumber } : {}) };
}

/** Packages of the Java platform and common JVM runtimes; their frames are never workspace code. */
const JVM_RUNTIME_PACKAGE = /^(?:java|javax|jdk|sun|com\.sun|kotlin|kotlinx|scala)\./u;

/**
 * `at com.example.Bar.run(Bar.java:42)` and `at java.base/java.util.Objects.requireNonNull(Objects.java:233)`:
 * the package gives the file's folders (`com/example/Bar.java`); a module prefix (`java.base/`) or a
 * platform package marks runtime code.
 */
function parseJavaFrame(line: string): StackFrame | undefined {
  const match =
    /^\s*at\s+(?:[\w.$-]+\/\/)?(?:(?<module>[\w.$-]+(?:@[\w.-]+)?)\/)?(?<method>[\w$.<>]+)\((?<file>[\w$-]+\.(?:java|kt|scala|groovy)):(?<line>\d+)\)/u.exec(line);
  if (!match?.groups) return undefined;
  const { module, method, file } = match.groups;
  const lineNumber = Number.parseInt(match.groups.line!, 10);
  // `com.example.Bar$Inner.run` → package `com.example` (segments before the first upper-case one).
  const qualified = method!.split(".").slice(0, -1);
  const firstClass = qualified.findIndex((part) => /^[A-Z]/u.test(part));
  const packageParts = firstClass >= 0 ? qualified.slice(0, firstClass) : qualified.slice(0, -1);
  const path = [...packageParts, file!].join("/");
  const library = Boolean(module && /^(?:java|jdk)\./u.test(module)) || JVM_RUNTIME_PACKAGE.test(qualified.join("."));
  return { path, ...(Number.isSafeInteger(lineNumber) && lineNumber > 0 ? { line: lineNumber } : {}), ...(library ? { library: true as const } : {}) };
}

function parsePathToken(raw: string): StackFrame | undefined {
  let token = raw;
  if (!token) return undefined;
  // Node ES modules print `file:///abs/path.js:3:7`; any other URL is not a source frame.
  if (token.startsWith("file://")) token = decodeFileUrl(token.slice("file://".length));
  else if (token.includes("://")) return undefined;
  // `node:internal/...` and `node:fs` frames are the runtime's own code.
  if (token.startsWith("node:")) return undefined;
  // The first ':' separates the path from line and column. A Windows drive letter (`C:`) fails the
  // file-name test below and is dropped, as in the original.
  const colon = token.indexOf(":");
  const path = colon >= 0 ? token.slice(0, colon) : token;
  const tail = colon >= 0 ? token.slice(colon + 1) : "";
  if (!looksLikeFilePath(path)) return undefined;
  const digits = /^\d+/u.exec(tail)?.[0];
  const line = digits ? Number.parseInt(digits, 10) : undefined;
  // A bare dotted name without a line (`com.example.Bar.run`, `module.method`) is a symbol, not a frame.
  if (line === undefined && !path.includes("/") && !path.includes("\\")) return undefined;
  return { path, ...(line !== undefined && Number.isSafeInteger(line) && line > 0 ? { line } : {}) };
}

function decodeFileUrl(rest: string): string {
  try {
    return decodeURIComponent(rest);
  } catch {
    return rest;
  }
}

/**
 * A path looks like a file when its last segment has an extension of at most 8 alphanumeric
 * characters including at least one letter (so versions such as `1.0` are not files).
 */
function looksLikeFilePath(path: string): boolean {
  const name = path.split(/[/\\]/u).at(-1) ?? path;
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot + 1 >= name.length) return false;
  const extension = name.slice(dot + 1);
  return extension.length <= 8 && /^[A-Za-z0-9]+$/u.test(extension) && /[A-Za-z]/u.test(extension);
}

function normalize(path: string): string {
  const replaced = path.replace(/\\/gu, "/");
  return replaced.startsWith("./") ? replaced.slice(2) : replaced;
}

function basename(path: string): string {
  return path.split("/").at(-1) ?? path;
}

function commonSuffixLength(left: string, right: string): number {
  let count = 0;
  while (count < left.length && count < right.length && left[left.length - 1 - count] === right[right.length - 1 - count]) count += 1;
  return count;
}
