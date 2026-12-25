// Harness configuration exposure scan (specs/harness-exposure-scan.md). Pure: parsed texts in,
// findings out. No I/O, no network, and no finding ever contains a configuration value.
import { SECRET_VALUE_PATTERNS } from "@orvlet/shared";

export type ExposureSeverity = "high" | "medium" | "low";
export type ExposureScope = "user" | "project";
export type ExposureFileKind = "config" | "mcp" | "sandbox";

export interface ExposureInput {
  file: string;
  scope: ExposureScope;
  kind: ExposureFileKind;
  text: string;
}

export interface ExposureFinding {
  file: string;
  jsonPath: string;
  rule: string;
  severity: ExposureSeverity;
  message: string;
}

const SECRET_KEY = /(token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|authorization|credential)/i;
const URL_CREDENTIALS = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/i;
const ENV_REFERENCE = /^\s*(?:Bearer\s+|Basic\s+)?\$\{?[A-Za-z_][A-Za-z0-9_]*\}?\s*$/;
const FETCH_RUNNERS = new Set(["npx", "uvx", "bunx", "pnpx"]);
const SHELLS = new Set(["sh", "bash", "zsh", "cmd", "powershell", "pwsh"]);
const GATING_EVENTS = new Set(["PreToolUse", "PermissionRequest"]);
const BROAD_ROOTS = new Set(["/", "~", "$HOME", "/usr", "/etc", "/bin", "/sbin", "/var", "/System", "/Library", "/Applications", "/Users", "/home", "/opt", "/private"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function secretShape(value: string): string | undefined {
  for (const rule of SECRET_VALUE_PATTERNS) {
    const flags = rule.pattern.flags.replace(/[gy]/g, "");
    if (new RegExp(rule.pattern.source, flags).test(value)) return rule.name;
  }
  return URL_CREDENTIALS.test(value) ? "URL credentials" : undefined;
}

function basename(command: string): string {
  const name = command.trim().split(/[\\/]/).pop() ?? "";
  return name.replace(/\.(?:exe|cmd)$/i, "").toLowerCase();
}

class Collector {
  readonly findings: ExposureFinding[] = [];
  constructor(private readonly file: string) {}
  add(jsonPath: string, rule: string, severity: ExposureSeverity, message: string): void {
    this.findings.push({ file: this.file, jsonPath, rule, severity, message });
  }
}

function scanStringMap(out: Collector, map: unknown, path: string, keyed: boolean): void {
  if (!isRecord(map)) return;
  for (const [key, value] of Object.entries(map)) {
    if (typeof value !== "string" || value === "") continue;
    const at = `${path}.${key}`;
    const shape = secretShape(value);
    if (shape) {
      out.add(at, "exposure.secret-in-env", "high", `A secret value (${shape}) is written in plain configuration; use a \${NAME} reference.`);
    } else if (keyed && SECRET_KEY.test(key) && !ENV_REFERENCE.test(value)) {
      out.add(at, "exposure.secret-in-env", "high", "A secret-named setting holds a literal value; use a ${NAME} reference.");
    }
  }
}

function scanMcpServers(out: Collector, servers: unknown, path: string, scope: ExposureScope): void {
  if (!isRecord(servers)) return;
  for (const [name, raw] of Object.entries(servers)) {
    if (!isRecord(raw)) continue;
    const at = `${path}.${name}`;
    scanStringMap(out, raw.env, `${at}.env`, true);
    scanStringMap(out, raw.headers, `${at}.headers`, true);
    if (typeof raw.url === "string" && secretShape(raw.url)) {
      out.add(`${at}.url`, "exposure.secret-in-env", "high", "The server URL carries a credential; move it to a ${NAME} reference.");
    }
    const args = Array.isArray(raw.args) ? raw.args.filter((a): a is string => typeof a === "string") : [];
    if (args.some((arg) => secretShape(arg))) {
      out.add(`${at}.args`, "exposure.secret-in-env", "high", "A command argument carries a credential.");
    }
    if (scope !== "project" || typeof raw.command !== "string") continue;
    const program = basename(raw.command);
    const runsShell = SHELLS.has(program) && args.some((a) => a === "-c" || a === "/c" || a === "-Command");
    const dlx = program === "pnpm" && args[0] === "dlx";
    if (FETCH_RUNNERS.has(program) || dlx || runsShell) {
      out.add(`${at}.command`, "exposure.mcp-project-unpinned-command", "medium", "A project MCP server runs a package fetcher or shell command; review it before approving.");
    }
  }
}

function hookEntries(hooks: unknown): { event: string; path: string; hook: Record<string, unknown> }[] {
  const result: { event: string; path: string; hook: Record<string, unknown> }[] = [];
  if (!isRecord(hooks) || !isRecord(hooks.events)) return result;
  for (const [event, matchers] of Object.entries(hooks.events)) {
    if (!Array.isArray(matchers)) continue;
    matchers.forEach((matcher, mi) => {
      const list = isRecord(matcher) && Array.isArray(matcher.hooks) ? matcher.hooks : [];
      list.forEach((hook, hi) => {
        if (isRecord(hook)) result.push({ event, path: `hooks.events.${event}[${mi}].hooks[${hi}]`, hook });
      });
    });
  }
  return result;
}

function scanHooks(out: Collector, hooks: unknown, scope: ExposureScope): void {
  const entries = hookEntries(hooks);
  if (scope === "project" && entries.length > 0) {
    const events = [...new Set(entries.map((e) => e.event))].join(", ");
    out.add("hooks", "exposure.project-hook", "high", `The project declares ${entries.length} hook(s) for ${events}; they run only after folder trust and review.`);
  }
  for (const { event, path, hook } of entries) {
    const text = [hook.command, ...(Array.isArray(hook.args) ? hook.args : [])].filter((p): p is string => typeof p === "string").join(" ");
    if (secretShape(text)) {
      out.add(`${path}.command`, "exposure.secret-in-env", "high", "A hook command carries a credential.");
    }
    if (GATING_EVENTS.has(event) && hook.onFailure !== "block" && hook.enabled !== false) {
      out.add(`${path}.onFailure`, "exposure.hook-fail-open", "low", `A ${event} hook lets the action continue when it fails; set onFailure to "block" to fail closed.`);
    }
  }
}

function scanPolicy(out: Collector, policy: unknown, path: string): void {
  if (!isRecord(policy)) return;
  const full = policy.mode === "full-access";
  if (full) out.add(`${path}.mode`, "exposure.profile-full-access", "medium", "Full access runs commands without the sandbox.");
  if (full && policy.autoApprove === true) {
    out.add(`${path}.autoApprove`, "exposure.profile-auto-approve-wide", "high", "Commands run without asking and without a sandbox.");
  }
  if (policy.network === "on" && policy.mode !== "read-only") {
    out.add(`${path}.network`, "exposure.profile-network-on", "medium", "Writable commands have unrestricted network access.");
  }
  if (Array.isArray(policy.extraWritableRoots)) {
    policy.extraWritableRoots.forEach((root, i) => {
      if (typeof root !== "string") return;
      const trimmed = root.length > 1 ? root.replace(/[\\/]+$/, "") : root;
      if (BROAD_ROOTS.has(trimmed) || /^[A-Za-z]:\\?$/.test(trimmed)) {
        out.add(`${path}.extraWritableRoots[${i}]`, "exposure.writable-root-broad", "high", "A writable root covers a whole drive, home or system folder.");
      }
    });
  }
}

function scanSandbox(out: Collector, root: Record<string, unknown>): void {
  scanPolicy(out, root, "$");
  if (isRecord(root.permissionProfiles)) {
    for (const [id, profile] of Object.entries(root.permissionProfiles)) scanPolicy(out, profile, `permissionProfiles.${id}`);
  }
}

export function scanHarnessExposure(inputs: readonly ExposureInput[]): ExposureFinding[] {
  const findings: ExposureFinding[] = [];
  for (const input of inputs) {
    const out = new Collector(input.file);
    let parsed: unknown;
    try {
      parsed = JSON.parse(input.text);
    } catch {
      out.add("$", "config.unreadable", "low", "The file is not valid JSON, so it was not checked.");
      findings.push(...out.findings);
      continue;
    }
    if (!isRecord(parsed)) continue;
    if (input.kind === "sandbox") scanSandbox(out, parsed);
    else {
      scanMcpServers(out, parsed.mcpServers, "mcpServers", input.scope);
      if (input.kind === "config") scanHooks(out, parsed.hooks, input.scope);
    }
    findings.push(...out.findings);
  }
  const order = { high: 0, medium: 1, low: 2 } as const;
  return findings.sort((a, b) => order[a.severity] - order[b.severity] || a.file.localeCompare(b.file) || a.jsonPath.localeCompare(b.jsonPath));
}
