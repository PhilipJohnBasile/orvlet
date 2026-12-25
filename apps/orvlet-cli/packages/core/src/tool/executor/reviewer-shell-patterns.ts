import { basename } from "node:path";

export const PROTECTED_FILE_NAMES = ["approval-reviewer.json", "reviewer-policy.md"] as const;
/** Quotes, backslashes and `$'…'` quoting removed, lower case: `.or""vlet` and `$'.orvlet'` read as `.orvlet`. */
export function normalize(text: string): string {
  return text
    .replace(/\$'((?:\\.|[^'])*)'/gu, (_match, body: string) =>
      body.replace(/\\x([0-9a-f]{2})/giu, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))).replace(/\\(.)/gu, "$1"),
    )
    .replace(/["'\\]/gu, "")
    .toLowerCase();
}

/** A shell glob or brace pattern as a regular expression (dot names need a literal leading dot). */
export function globMatches(pattern: string, name: string, dotFilesMatch = false): boolean {
  if (!dotFilesMatch && name.startsWith(".") && !pattern.startsWith(".")) return false;
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "*") source += ".*";
    else if (char === "?") source += ".";
    else if (char === "[") {
      const close = pattern.indexOf("]", index + 1);
      if (close < 0) return true;
      source += `[${pattern.slice(index + 1, close).replace(/^!/u, "^").replace(/\\/gu, "\\\\")}]`;
      index = close;
    } else if (char === "{") {
      const close = pattern.indexOf("}", index + 1);
      if (close < 0) return true;
      source += `(${pattern.slice(index + 1, close).split(",").map((part) => part.replace(/[.+^$()|\\]/gu, "\\$&").replace(/\*/gu, ".*")).join("|")})`;
      index = close;
    } else source += char.replace(/[.+^$()|\\]/gu, "\\$&");
  }
  try {
    return new RegExp(`^${source}$`, "u").test(name);
  } catch {
    return true;
  }
}

const HOME_WORD = /^(?:~|\$home|\$\{home\}|\/users\/[^/]+|\/home\/[^/]+)\/?$/u;

/** Names an fd regular expression must not be able to match. */
const FD_SENSITIVE = ["licy", "review", "approval", "orvlet", ".orvlet", ...PROTECTED_FILE_NAMES];
const CD_TO_HOME =
  /(?:^|[;&|(]\s*)(?:builtin\s+|command\s+)?cd\s*(?:$|[;&|)])|(?:^|[;&|(]\s*)(?:builtin\s+|command\s+)?cd\s+(?:~[a-z0-9_.-]*|\$home|\$\{home\})\/?(?:\s|$|[;&|)])/u;

const FD_COMMANDS = new Set(["fd", "fdfind"]);

/** True when an `fd` (or `fdfind`) pattern (a regular expression unless `-g`) could match a sensitive name. */
function fdPatternsMayMatch(words: readonly string[]): boolean {
  const start = words.findIndex((word) => FD_COMMANDS.has(basename(word)));
  if (start < 0) return false;
  const glob = words.includes("-g") || words.includes("--glob");
  for (const word of words.slice(start + 1)) {
    if (word.startsWith("-")) continue;
    if (glob) {
      if (FD_SENSITIVE.some((name) => globMatches(word, name, true))) return true;
      continue;
    }
    try {
      const pattern = new RegExp(word, "iu");
      if (FD_SENSITIVE.some((name) => pattern.test(name))) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/** Shell text that could reach `~/.orvlet` or a reviewer file (fail closed). */
export function shellTextMayTouchReviewerFiles(text: string): boolean {
  const normalized = normalize(text);
  if (normalized.includes("orvlet/cli")) return true;
  if (PROTECTED_FILE_NAMES.some((name) => normalized.includes(name))) return true;
  const words = normalized.split(/[\s;&|<>()`=]+/u).filter(Boolean);
  // `find` name and path patterns match dot files too (and `-regex` is a regular expression).
  const findPatterns = words.includes("find") || words.some((word) => FD_COMMANDS.has(basename(word)));
  if (words.includes("find") && /orvlet|review|approval|licy/u.test(normalized)) return true;
  // A regular expression can match any name: fail closed.
  if (words.includes("find") && (words.includes("-regex") || words.includes("-iregex"))) return true;
  if (fdPatternsMayMatch(words)) return true;
  // `cd`, `cd ~`, `cd ~user`, `cd $HOME` (also `builtin cd`, `command cd`) go to a home folder;
  // then a dot path, `.` or a glob reaches it.
  const inHome = CD_TO_HOME.test(normalized);
  for (const word of words) {
    // `~/.orvlet` (or under the home folder by any spelling), or the `.orvlet` folder itself.
    if (/(?:^|\/)\.orvlet\/?$/u.test(word) || /(?:~|\$home|\$\{home\}|\/users\/[^/]+|\/home\/[^/]+)\/\.orvlet/u.test(word)) return true;
    // The home folder itself as an argument (`rm -rf ~`, `mv $HOME x`).
    if (HOME_WORD.test(word)) return true;
    if (inHome && ((word.startsWith(".") && !word.startsWith("./")) || /[*?[{]/u.test(word))) return true;
    if (!/[*?[{]/u.test(word)) continue;
    // Any glob or brace segment that could match `.orvlet`, `cli` under it, or a reviewer file.
    for (const segment of word.split("/")) {
      if (!/[*?[{]/u.test(segment)) continue;
      if (globMatches(segment, ".orvlet", findPatterns)) return true;
      if (PROTECTED_FILE_NAMES.some((name) => globMatches(segment, name, findPatterns) && (findPatterns || /rev|appr|pol/u.test(segment)))) {
        return true;
      }
    }
  }
  return false;
}
