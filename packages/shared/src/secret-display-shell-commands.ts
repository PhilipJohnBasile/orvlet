// Command-aware display masking (specs/secret-display-masking.md, "What is masked"): passwords
// that a known command takes as an ordinary argument, found by a linear shell-word scan instead of
// backtracking regular expressions. Pure; display only.

export interface ShellSpan {
  start: number;
  end: number;
}

interface Word {
  text: string;
  start: number;
  end: number;
}

interface Segment {
  words: Word[];
  /** The segment receives the previous segment's output through a single `|`. */
  pipedIn: boolean;
}

/** Splits text into command segments of shell words, honoring quotes and backslash escapes. */
function shellSegments(text: string): Segment[] {
  const segments: Segment[] = [];
  let words: Word[] = [];
  let pipedIn = false;
  let wordStart = -1;
  let quote: string | null = null;
  const endWord = (end: number) => {
    if (wordStart >= 0) words.push({ text: text.slice(wordStart, end), start: wordStart, end });
    wordStart = -1;
  };
  const endSegment = (nextPiped: boolean) => {
    if (words.length > 0) segments.push({ words, pipedIn });
    words = [];
    pipedIn = nextPiped;
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quote) {
      if (char === "\\" && quote === '"') index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "\\") {
      if (wordStart < 0) wordStart = index;
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      if (wordStart < 0) wordStart = index;
      quote = char;
      continue;
    }
    if (char === " " || char === "\t" || char === "\r") {
      endWord(index);
      continue;
    }
    if (char === "\n" || char === ";" || char === "&" || char === "|") {
      endWord(index);
      const single = char === "|" && text[index + 1] !== "|" && text[index - 1] !== "|";
      endSegment(single);
      continue;
    }
    if (wordStart < 0) wordStart = index;
  }
  endWord(text.length);
  endSegment(false);
  return segments;
}

const PREFIX_WORDS = new Set(["sudo", "env", "command", "exec", "time", "nohup", "doas"]);
const MYSQL_CLIENTS = new Set(["mysql", "mysqldump", "mysqladmin", "mysqlimport", "mysqlcheck", "mysqlshow", "mariadb", "mariadb-dump", "mariadb-admin"]);
const REGISTRY_LOGIN_CLIENTS = new Set(["docker", "podman", "nerdctl", "buildah", "skopeo", "helm", "oras"]);
const STDIN_SECRET_FLAGS = /^--(?:password-stdin|with-token|token-stdin)$/;

function commandIndex(words: Word[]): number {
  let index = 0;
  while (index < words.length && (PREFIX_WORDS.has(words[index]!.text) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!.text))) index += 1;
  return index;
}

function baseName(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1);
}

/** The literal part of a word from `offset`, without surrounding quotes; null for empty or `$` references. */
function literalSpan(word: Word, offset = 0): ShellSpan | null {
  let start = word.start + offset;
  let end = word.end;
  const inner = word.text.slice(offset);
  if (inner.length >= 2 && (inner[0] === '"' || inner[0] === "'") && inner.endsWith(inner[0]!)) {
    start += 1;
    end -= 1;
  }
  if (end <= start) return null;
  const value = inner.replace(/^["']|["']$/g, "");
  if (!value || value.startsWith("$") || value.startsWith("-")) return null;
  return { start, end };
}

/** Letters and digits mixed, at least 12 characters, no spaces: a credential rather than a word. */
function looksRandom(value: string): boolean {
  return value.length >= 12 && !/\s/.test(value) && /[A-Za-z]/.test(value) && /\d/.test(value);
}

function push(spans: ShellSpan[], span: ShellSpan | null): void {
  if (span) spans.push(span);
}

export function shellCommandPasswordSpans(text: string): ShellSpan[] {
  const spans: ShellSpan[] = [];
  const segments = shellSegments(text);
  segments.forEach((segment, segmentIndex) => {
    const { words } = segment;
    const first = commandIndex(words);
    const command = words[first] ? baseName(words[first].text) : "";
    const args = words.slice(first + 1);
    const next = (index: number) => args[index + 1];
    const hasStdinSecret = args.some((word) => STDIN_SECRET_FLAGS.test(word.text));
    args.forEach((word, index) => {
      const value = word.text;
      if ((command === "curl" || command === "wget") && /^(?:-u|--user|--proxy-user|--http-user)$/.test(value)) {
        const credential = next(index);
        const colon = credential?.text.indexOf(":") ?? -1;
        if (credential && colon > 0) push(spans, literalSpan(credential, colon + 1));
      }
      if (MYSQL_CLIENTS.has(command) && /^-p./.test(value)) push(spans, literalSpan(word, 2));
      if (command === "redis-cli" && value === "-a") push(spans, next(index) ? literalSpan(next(index)!) : null);
      if (command === "sshpass") {
        if (value === "-p") push(spans, next(index) ? literalSpan(next(index)!) : null);
        else if (/^-p./.test(value)) push(spans, literalSpan(word, 2));
      }
      if (REGISTRY_LOGIN_CLIENTS.has(command) && args.some((item) => item.text === "login") && value === "-p") {
        push(spans, next(index) ? literalSpan(next(index)!) : null);
      }
      // `zip -P pw`, `unzip -P pw`, `7z a -ppw`, `az login -p pw`, `twine upload -p pw`,
      // `ssh-keygen -N pw` (new passphrase) / `-P pw` (old passphrase).
      const flagValue: Record<string, string[]> = { zip: ["-P"], unzip: ["-P"], az: ["-p"], twine: ["-p"], "ssh-keygen": ["-N", "-P"] };
      if (flagValue[command]?.includes(value)) push(spans, next(index) ? literalSpan(next(index)!) : null);
      if ((command === "7z" || command === "7za" || command === "7zz") && /^-p./.test(value)) push(spans, literalSpan(word, 2));
      if (value === "<<<" && hasStdinSecret) push(spans, next(index) ? literalSpan(next(index)!) : null);
    });
    // `htpasswd -b [flags] file user password` (`-n`: `htpasswd -nb user password`).
    if (command === "htpasswd") {
      const flags = args.filter((word) => word.text.startsWith("-")).map((word) => word.text).join("");
      if (/b/.test(flags)) {
        const positional = args.filter((word) => !word.text.startsWith("-"));
        push(spans, positional[/n/.test(flags) ? 1 : 2] ? literalSpan(positional[/n/.test(flags) ? 1 : 2]!) : null);
      }
    }
    // `vault login <token>`: the first positional argument (not `key=value` auth-method fields).
    if (command === "vault" && args[0]?.text === "login") {
      const token = args.slice(1).find((word) => !word.text.startsWith("-") && !word.text.includes("="));
      push(spans, token ? literalSpan(token) : null);
    }
    // `echo <secret> | docker login --password-stdin` / `| gh auth login --with-token`; and a
    // random-looking literal piped into `base64` (encoding a credential).
    const following = segments[segmentIndex + 1];
    if ((command === "echo" || command === "printf") && following?.pipedIn) {
      const followingCommand = following.words[commandIndex(following.words)]?.text ?? "";
      if (following.words.some((word) => STDIN_SECRET_FLAGS.test(word.text))) {
        for (const word of args) if (!word.text.startsWith("-")) push(spans, literalSpan(word));
      } else if (baseName(followingCommand) === "base64") {
        for (const word of args) {
          const inner = word.text.replace(/^["']|["']$/g, "");
          if (!word.text.startsWith("-") && looksRandom(inner)) push(spans, literalSpan(word));
        }
      }
    }
  });
  return spans;
}

/** `Cookie: a=…; b=…` masks every value; `Set-Cookie: name=…; Path=/` masks the cookie's own value. */
export function cookieValueSpans(text: string): ShellSpan[] {
  const spans: ShellSpan[] = [];
  for (const header of text.matchAll(/\b(set-cookie|cookie)[ \t]*:[ \t]*([^\r\n"']*)/gi)) {
    const setCookie = header[1]!.toLowerCase() === "set-cookie";
    const base = (header.index ?? 0) + header[0].length - header[2]!.length;
    for (const pair of header[2]!.matchAll(/([^=;\s]+)=([^;\s]*)/g)) {
      const value = pair[2]!;
      if (value.length >= 6 && !value.startsWith("$")) {
        const start = base + (pair.index ?? 0) + pair[0].length - value.length;
        spans.push({ start, end: start + value.length });
      }
      if (setCookie) break;
    }
  }
  return spans;
}
