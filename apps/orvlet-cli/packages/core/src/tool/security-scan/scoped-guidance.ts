// Scoped SECURITY.md files that steer security_scan (specs/security-scan.md, "Scoped SECURITY.md").
// A SECURITY.md in the workspace root or any subfolder applies to the files at or below its folder.
// Only lines that start with `orvlet-scan:` are directives, so ordinary prose never steers a scan.
import { posix } from "node:path";
import type { SecurityScanSeverity, SecurityScanSteering } from "@orvlet/contracts";
import type { RawSecurityFinding } from "./baseline.js";

export const SECURITY_GUIDANCE_FILE = "SECURITY.md";
const MAX_GUIDANCE_LINES = 20;
const MAX_DIRECTIVES_PER_FILE = 200;
const SEVERITIES = new Set<string>(["high", "medium", "low"]);
const DIRECTIVE = /^\s*(?:[-*+]\s+)?orvlet-scan:\s*(ignore-rule|ignore-path|severity|focus|guidance)\b[\s:]*(.*?)\s*$/iu;

export interface GuidanceDirectives {
  ignoreRules: string[];
  /** Globs relative to the SECURITY.md folder. */
  ignorePaths: string[];
  severity: Map<string, SecurityScanSeverity>;
  focus: string[];
  guidance: string[];
}

export function emptyDirectives(): GuidanceDirectives {
  return { ignoreRules: [], ignorePaths: [], severity: new Map(), focus: [], guidance: [] };
}

/** The directives of one SECURITY.md text; malformed directive values are skipped. */
export function parseSecurityGuidance(text: string): GuidanceDirectives {
  const result = emptyDirectives();
  let seen = 0;
  for (const line of text.split(/\r?\n/u)) {
    const match = DIRECTIVE.exec(line);
    if (!match || seen >= MAX_DIRECTIVES_PER_FILE) continue;
    const key = match[1]!.toLowerCase();
    const value = match[2]!.trim();
    if (!value) continue;
    seen += 1;
    if (key === "ignore-rule") result.ignoreRules.push(value);
    else if (key === "ignore-path") result.ignorePaths.push(value.replace(/^\.\//u, ""));
    else if (key === "focus") result.focus.push(value);
    else if (key === "guidance") result.guidance.push(value.slice(0, 300));
    else {
      const pair = /^([\w.-]+)\s*=\s*(\w+)$/u.exec(value);
      const level = pair?.[2]?.toLowerCase();
      if (pair && level && SEVERITIES.has(level)) result.severity.set(pair[1]!, level as SecurityScanSeverity);
    }
  }
  return result;
}

function ruleMatches(pattern: string, rule: string): boolean {
  return pattern.endsWith("*") ? rule.startsWith(pattern.slice(0, -1)) : rule === pattern || rule.startsWith(`${pattern}.`);
}

export function globToRegExp(glob: string): RegExp {
  let source = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]!;
    if (char === "*") {
      if (glob[index + 1] === "*") {
        index += 1;
        if (glob[index + 1] === "/") {
          index += 1;
          source += "(?:.*/)?";
        } else source += ".*";
      } else source += "[^/]*";
    } else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
  }
  return new RegExp(`^${source}$`, "u");
}

interface Scope {
  /** Workspace-relative folder ("" for the root), posix separators. */
  dir: string;
  file: string;
  directives: GuidanceDirectives;
}

/** Finds and caches the SECURITY.md files that apply to scanned files. */
export class ScopedGuidance {
  private readonly scopes = new Map<string, Scope | null>();
  private readonly used = new Set<string>();
  private suppressed = 0;
  private ignored = 0;
  private adjusted = 0;
  private readonly guidance: string[] = [];

  constructor(private readonly readGuidanceFile: (relativeFile: string) => Promise<string | undefined>) {}

  private async scopeFor(dir: string): Promise<Scope | null> {
    const cached = this.scopes.get(dir);
    if (cached !== undefined) return cached;
    const file = dir ? posix.join(dir, SECURITY_GUIDANCE_FILE) : SECURITY_GUIDANCE_FILE;
    const text = await this.readGuidanceFile(file);
    const scope = text === undefined ? null : { dir, file, directives: parseSecurityGuidance(text) };
    this.scopes.set(dir, scope);
    return scope;
  }

  /** The scopes from the workspace root down to the file's folder. */
  private async chain(relativeFile: string): Promise<Scope[]> {
    const parts = posix.dirname(relativeFile).split("/").filter((part) => part && part !== ".");
    const dirs = [""];
    for (const [index] of parts.entries()) dirs.push(parts.slice(0, index + 1).join("/"));
    const found: Scope[] = [];
    for (const dir of dirs) {
      const scope = await this.scopeFor(dir);
      if (scope) found.push(scope);
    }
    return found;
  }

  private markUsed(scope: Scope): void {
    if (this.used.has(scope.file)) return;
    this.used.add(scope.file);
    for (const line of scope.directives.guidance) {
      if (this.guidance.length < MAX_GUIDANCE_LINES) this.guidance.push(`${scope.file}: ${line}`);
    }
  }

  /** True when a SECURITY.md ignores the file. */
  async ignoresFile(relativeFile: string): Promise<boolean> {
    for (const scope of await this.chain(relativeFile)) {
      const inside = scope.dir ? relativeFile.slice(scope.dir.length + 1) : relativeFile;
      if (scope.directives.ignorePaths.some((glob) => globToRegExp(glob).test(inside))) {
        this.markUsed(scope);
        this.ignored += 1;
        return true;
      }
    }
    return false;
  }

  /** The file's findings after ignore-rule, focus and severity directives. */
  async steer(relativeFile: string, findings: RawSecurityFinding[]): Promise<RawSecurityFinding[]> {
    const chain = await this.chain(relativeFile);
    if (chain.length === 0) return findings;
    for (const scope of chain) this.markUsed(scope);
    const ignoreRules = chain.flatMap((scope) => scope.directives.ignoreRules);
    const focus = chain.flatMap((scope) => scope.directives.focus);
    const severity = new Map<string, SecurityScanSeverity>();
    for (const scope of chain) for (const [rule, level] of scope.directives.severity) severity.set(rule, level);
    const kept: RawSecurityFinding[] = [];
    for (const finding of findings) {
      if (ignoreRules.some((pattern) => ruleMatches(pattern, finding.rule))) {
        this.suppressed += 1;
        continue;
      }
      if (focus.length > 0 && !focus.some((pattern) => ruleMatches(pattern, finding.rule))) {
        this.suppressed += 1;
        continue;
      }
      const level = [...severity].filter(([pattern]) => ruleMatches(pattern, finding.rule)).at(-1)?.[1];
      if (level && level !== finding.severity) {
        this.adjusted += 1;
        kept.push({ ...finding, severity: level });
      } else kept.push(finding);
    }
    return kept;
  }

  summary(): SecurityScanSteering | undefined {
    if (this.used.size === 0) return undefined;
    return {
      files: [...this.used].sort(),
      suppressedFindings: this.suppressed,
      ignoredFiles: this.ignored,
      adjustedFindings: this.adjusted,
      guidance: this.guidance,
    };
  }
}
