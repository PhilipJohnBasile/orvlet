// security_scan rules (specs/security-scan.md). Pure line matching: each rule names the file
// extensions it applies to and a pattern; secrets come from the shared value patterns.
import { createHash } from "node:crypto";
import {
  SECRET_VALUE_PATTERNS,
  URL_CREDENTIAL_PATTERN,
} from "@orvlet/shared";
import type { SecurityScanSeverity } from "@orvlet/contracts";
import type { RawSecurityFinding } from "./baseline.js";

export const MAX_SCANNED_LINE_CHARS = 2_000;
const SNIPPET_CHARS = 200;
const REDACTED = "[redacted]";
export const IGNORE_COMMENT = "security-scan: ignore";

const JS = ["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts", "vue", "svelte"];
const PY = ["py", "pyw"];
const GO = ["go"];
const CODE = [...JS, ...PY, ...GO, "java", "kt", "rb", "php", "cs", "rs", "swift", "sh", "bash", "zsh", "ps1", "yaml", "yml", "json", "toml", "ini", "cfg", "conf", "env", "properties", "xml", "gradle", "tf"];
const SQL_LANGS = [...JS, ...PY, ...GO, "java", "kt", "rb", "php", "cs"];

interface CodeRule {
  id: string;
  severity: SecurityScanSeverity;
  message: string;
  extensions: readonly string[];
  pattern: RegExp;
}

const NON_LITERAL_ARGUMENT = String.raw`(?!\s*(?:"[^"]*"|'[^']*'|\x60[^\x60$]*\x60)\s*\))`;
const SQL_WORD = String.raw`\b(?:SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b`;

export const CODE_RULES: readonly CodeRule[] = [
  {
    id: "code.js-eval",
    severity: "high",
    message: "eval or new Function with a non-literal argument runs code built at run time.",
    extensions: JS,
    pattern: new RegExp(String.raw`(?:(?<![\w.$])eval|\bnew\s+Function)\s*\(${NON_LITERAL_ARGUMENT}`, "u"),
  },
  {
    id: "code.js-exec-interpolated",
    severity: "high",
    message: "A shell command built from a template or concatenation can be injected; use execFile or spawn with arguments.",
    extensions: JS,
    pattern: /\b(?:exec|execSync)\s*\(\s*(?:`[^`]*\$\{|[^,)]*\+\s*[\w$])/u,
  },
  {
    id: "code.py-eval",
    severity: "high",
    message: "eval or exec with a non-literal argument runs code built at run time.",
    extensions: PY,
    pattern: new RegExp(String.raw`(?<![\w.])(?:eval|exec)\s*\(${NON_LITERAL_ARGUMENT}`, "u"),
  },
  {
    id: "code.shell-true",
    severity: "high",
    message: "subprocess with shell=True runs the command through a shell; pass a list of arguments instead.",
    extensions: PY,
    pattern: /\bsubprocess\.\w+\s*\(.*\bshell\s*=\s*True\b/u,
  },
  {
    id: "code.os-system",
    severity: "medium",
    message: "os.system or os.popen runs a shell command; prefer subprocess with a list of arguments.",
    extensions: PY,
    pattern: new RegExp(String.raw`\bos\.(?:system|popen)\s*\(${NON_LITERAL_ARGUMENT}`, "u"),
  },
  {
    id: "code.sql-string-building",
    severity: "high",
    message: "SQL built from strings can be injected; use parameters (placeholders) instead.",
    extensions: SQL_LANGS,
    pattern: new RegExp(
      [
        // "SELECT … " + value, or value + " … WHERE"
        String.raw`["'][^"'\n]*${SQL_WORD}[^"'\n]*["']\s*(?:\+|%\s*[\w(]|\.format\s*\()`,
        // `SELECT … ${value}`
        String.raw`\x60[^\x60]*${SQL_WORD}[^\x60]*\$\{`,
        // f"SELECT … {value}"
        String.raw`\b[fF]["'][^"'\n]*${SQL_WORD}[^"'\n]*\{`,
        // fmt.Sprintf("SELECT … %s", …)
        String.raw`Sprintf\s*\(\s*["\x60][^"\x60]*${SQL_WORD}[^"\x60]*%[sv]`,
      ].join("|"),
      "iu",
    ),
  },
  {
    id: "code.tls-verification-disabled",
    severity: "high",
    message: "TLS certificate verification is disabled, so connections can be intercepted.",
    extensions: CODE,
    pattern:
      /\brejectUnauthorized\s*:\s*false\b|NODE_TLS_REJECT_UNAUTHORIZED\s*[=:]\s*["']?0\b|\bverify\s*=\s*False\b|\bInsecureSkipVerify\s*:\s*true\b|\bssl\._create_unverified_context\b|CURLOPT_SSL_VERIFY(?:PEER|HOST)\s*,\s*(?:false|0)\b|\bcurl\b[^\n|;]*\s(?:-k|--insecure)\b/u,
  },
  {
    id: "code.path-traversal-join",
    severity: "medium",
    message: "A file path built from request input can escape the intended folder (../); validate or normalize it first.",
    extensions: [...JS, ...PY],
    pattern:
      /\b(?:path\.(?:join|resolve)|os\.path\.join|open|readFile(?:Sync)?|createReadStream|sendFile|send_file)\s*\([^)\n]*\b(?:req\.(?:params|query|body)|request\.(?:args|form|values|GET|POST|params|query_params)|ctx\.(?:params|query))\b/u,
  },
  {
    id: "code.go-shell-exec",
    severity: "high",
    message: "exec.Command with sh -c and a built string can be injected; pass arguments separately.",
    extensions: GO,
    pattern: /\bexec\.Command(?:Context)?\s*\([^)]*["'](?:sh|bash)["']\s*,\s*["']-c["']\s*,\s*(?:fmt\.Sprintf|[^,)]*\+)/u,
  },
];

// A literal assigned to a name that says password, secret, token, API key or private key.
const HARDCODED_ASSIGNMENT =
  /(?<![\w-])([\w-]*?(?:password|passwd|secret|token|api[_-]?key|apikey|private[_-]?key|access[_-]?key)[\w-]*)["']?\s*(?::=|=|:)\s*["']([^"'\n]{8,})["']/iu;

const PLACEHOLDER = /^(?:changeme|change[_-]?me|example|placeholder|dummy|test|password|secret|your[_-].*|xxx+|\*+|\.\.\.|<[^>]*>|\$\{[^}]*\}|\{\{[^}]*\}\})$|^(?:x+|0+)$|process\.env|os\.environ|getenv|REPLACE|TODO/iu;

export function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  if (name.startsWith(".env")) return "env";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1) : "";
}

function redactLine(line: string): string {
  let result = line;
  for (const { pattern } of SECRET_VALUE_PATTERNS) result = result.replace(pattern, REDACTED);
  result = result.replace(URL_CREDENTIAL_PATTERN, (_match, scheme: string) => `${scheme}${REDACTED}@`);
  result = result.replace(HARDCODED_ASSIGNMENT, (match, _name: string, value: string) => match.replace(value, REDACTED));
  const trimmed = result.trim();
  return trimmed.length > SNIPPET_CHARS ? `${trimmed.slice(0, SNIPPET_CHARS)}…` : trimmed;
}

function secretFindingsOf(line: string): { rule: string; severity: SecurityScanSeverity; message: string }[] {
  const found: { rule: string; severity: SecurityScanSeverity; message: string }[] = [];
  for (const entry of SECRET_VALUE_PATTERNS) {
    // A private key block starts on its BEGIN line; the rest of the block is not repeated.
    const pattern = new RegExp(entry.pattern.source, entry.pattern.flags.replace("g", ""));
    if (pattern.test(line)) {
      found.push({ rule: entry.id, severity: entry.severity, message: `${entry.name} in the source; move it to a secret store or environment variable.` });
    }
  }
  if (new RegExp(URL_CREDENTIAL_PATTERN.source, "iu").test(line)) {
    found.push({ rule: "secret.url-credentials", severity: "high", message: "A URL carries a user name and password." });
  }
  const assignment = HARDCODED_ASSIGNMENT.exec(line);
  if (assignment && found.length === 0 && !PLACEHOLDER.test(assignment[2]!.trim())) {
    found.push({
      rule: "secret.hardcoded-assignment",
      severity: "medium",
      message: `${assignment[1]} is set to a literal value; load it from configuration or a secret store.`,
    });
  }
  return found;
}

/** Findings for one line (1-based `line`) of `file`. */
export function scanLine(file: string, extension: string, line: number, rawText: string): RawSecurityFinding[] {
  const text = rawText.length > MAX_SCANNED_LINE_CHARS ? rawText.slice(0, MAX_SCANNED_LINE_CHARS) : rawText;
  if (text.includes(IGNORE_COMMENT)) return [];
  const findings: RawSecurityFinding[] = [];
  let lineDigest: string | undefined;
  // Digest of the unredacted scanned line, so a different secret behind the same "[redacted]"
  // snippet (or a change past the snippet's 200 characters) changes the fingerprint
  // (specs/security-scan.md, "Fingerprints and the baseline"). Only the truncated hash leaves here.
  const digestOfLine = () =>
    (lineDigest ??= createHash("sha256").update(text.trim().replace(/\s+/gu, " ")).digest("hex").slice(0, 16));
  const add = (rule: string, severity: SecurityScanSeverity, message: string) =>
    findings.push({ file, line, severity, rule, message, snippet: redactLine(text), lineDigest: digestOfLine() });
  for (const secret of secretFindingsOf(text)) add(secret.rule, secret.severity, secret.message);
  for (const rule of CODE_RULES) {
    if (rule.extensions.includes(extension) && rule.pattern.test(text)) add(rule.id, rule.severity, rule.message);
  }
  return findings;
}

/** Every finding of a text file's lines; `lines` limits the scan to those 1-based line numbers. */
export function scanText(file: string, content: string, lines?: ReadonlySet<number>): RawSecurityFinding[] {
  const extension = extensionOf(file);
  const findings: RawSecurityFinding[] = [];
  for (const [index, text] of content.split(/\r?\n/u).entries()) {
    if (lines && !lines.has(index + 1)) continue;
    findings.push(...scanLine(file, extension, index + 1, text));
  }
  return findings;
}
