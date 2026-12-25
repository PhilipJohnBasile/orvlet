import type {
  ApprovalReviewerRequestFacts,
  ApprovalReviewerHardLimitResult,
} from "./hard-limit-result.js";
import {
  limit,
} from "./hard-limit-result.js";
import {
  WRAPPER_COMMANDS,
  SECRET_PATH_PATTERNS,
  AGENT_CONFIGURATION_PATTERNS,
} from "./hard-limit-tables.js";

export function unwrap(argv: readonly string[]): string[] {
  let current = [...argv];
  for (let guard = 0; guard < 8 && current.length > 0; guard += 1) {
    const name = baseName(current[0]!);
    if (!WRAPPER_COMMANDS.has(name)) return current;
    let index = 1;
    while (index < current.length) {
      const token = current[index]!;
      // Wrapper options may take values (`nice -n 5`, `env -u NAME`); the wrapped command is then
      // ambiguous, so the invocation is reported as uninspectable.
      if (token.startsWith("-")) return [];
      // env NAME=value …, timeout 10 …
      if ((name === "env" && token.includes("=")) || /^\d+(\.\d+)?[smhd]?$/.test(token)) {
        index += 1;
        continue;
      }
      break;
    }
    if (name === "env" && index >= current.length) return current;
    current = current.slice(index);
  }
  return current;
}

/**
 * The value attached to an option: `--name=value` gives `value`, a short option with an attached
 * value (`-t/dir`) gives `/dir`; a bare flag gives undefined.
 */
export function optionValue(arg: string): string | undefined {
  if (arg.startsWith("--")) {
    const equals = arg.indexOf("=");
    return equals > 0 ? arg.slice(equals + 1) : undefined;
  }
  return arg.length > 2 ? arg.slice(2) : undefined;
}

/**
 * An awk program that can run commands or write files (`system()`, pipes, `>` output, `getline`),
 * or one read from a file, cannot be inspected. Plain programs such as `{print $1}` can.
 */
export function isUninspectableAwkArgument(arg: string): boolean {
  if (arg === "-f" || arg.startsWith("-f") || arg.startsWith("--file")) return true;
  return /system|getline|[|>]/.test(arg);
}

export function isWriteRedirect(operator: string, target: string): boolean {
  if (!operator.includes(">")) return false;
  if ((operator === ">&" || operator === "<&") && (/^\d+$/.test(target) || target === "-")) {
    return false;
  }
  return true;
}

const DEVICE_PATHS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty"]);

/**
 * Returns a limit when a path names secrets or agent configuration, or (for writes and `cd`) when
 * it resolves outside the workspace. Relative paths are resolved against the workspace root.
 */
export function classifyPath(
  rawPath: string,
  facts: ApprovalReviewerRequestFacts,
  isWrite: boolean,
): ApprovalReviewerHardLimitResult | undefined {
  const path = rawPath.trim();
  if (path.length === 0) return undefined;
  if (DEVICE_PATHS.has(path)) return undefined;
  const sensitive = classifySensitiveToken(path, facts);
  if (sensitive) return sensitive;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path))
    return isWrite ? limit("network_egress", "url") : undefined;
  const resolved = resolvePath(path, facts);
  if (!resolved) return limit("outside_workspace", "unresolvable path");
  const sensitiveResolved = classifySensitiveToken(resolved, facts);
  if (sensitiveResolved) return sensitiveResolved;
  const root = facts.workspaceRoot ? normalizePosix(facts.workspaceRoot) : undefined;
  if (!root) return limit("outside_workspace", "no workspace root");
  const roots = [root, ...(facts.additionalWorkspaceRoots ?? []).map((folder) => normalizePosix(folder))];
  for (const candidate of roots) {
    if (resolved === candidate || resolved.startsWith(candidate.endsWith("/") ? candidate : `${candidate}/`)) {
      return undefined;
    }
  }
  return limit("outside_workspace", "path outside workspace");
}

/**
 * The "No project" folder Orvlet gives conversations without a project (`<data root>/.orvlet/
 * workspace/default`, or a dated sibling after the user turned it into a project). It lives under `.orvlet`, so without this every path in it would look like
 * agent configuration. Only when it is the task's own workspace root are its paths checked by the
 * part below the root; `.orvlet`, `.claude`, secrets and the like inside it still count.
 */
const NO_PROJECT_WORKSPACE_PATTERN = /\/\.orvlet\/workspace\/[^/.][^/]*$/u;

function noProjectWorkspaceRoot(facts: ApprovalReviewerRequestFacts | undefined): string | undefined {
  if (!facts?.workspaceRoot) return undefined;
  const root = normalizePosix(facts.workspaceRoot);
  return NO_PROJECT_WORKSPACE_PATTERN.test(root) ? root : undefined;
}

/** Inside the task's own "No project" folder, the part of an absolute path below that folder. */
function belowNoProjectRoot(value: string, facts: ApprovalReviewerRequestFacts | undefined): string {
  const root = noProjectWorkspaceRoot(facts);
  if (!root) return value;
  let absolute: string | undefined;
  if (value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value)) absolute = normalizePosix(value);
  else if ((value === "~" || value.startsWith("~/")) && facts?.homeDirectory) {
    absolute = normalizePosix(`${facts.homeDirectory}${value.slice(1)}`);
  }
  if (!absolute) return value;
  if (absolute === root) return ".";
  return absolute.startsWith(`${root}/`) ? absolute.slice(root.length + 1) : value;
}

export function classifySensitiveToken(
  token: string,
  facts?: ApprovalReviewerRequestFacts,
): ApprovalReviewerHardLimitResult | undefined {
  const value = belowNoProjectRoot(token.trim().replace(/^['"]|['"]$/g, ""), facts);
  if (value.length === 0) return undefined;
  if (SECRET_PATH_PATTERNS.some((pattern) => pattern.test(value))) {
    return limit("credentials", "secret path");
  }
  if (AGENT_CONFIGURATION_PATTERNS.some((pattern) => pattern.test(value))) {
    return limit("agent_configuration", "configuration path");
  }
  return undefined;
}

function resolvePath(path: string, facts: ApprovalReviewerRequestFacts): string | undefined {
  let absolute: string;
  if (path === "~" || path.startsWith("~/")) {
    if (!facts.homeDirectory) return undefined;
    absolute = `${facts.homeDirectory}${path.slice(1)}`;
  } else if (path.startsWith("~")) {
    return undefined;
  } else if (path.startsWith("/")) {
    absolute = path;
  } else if (/^[A-Za-z]:[\\/]/.test(path)) {
    absolute = path.replace(/\\/g, "/");
  } else {
    if (!facts.workspaceRoot) return undefined;
    absolute = `${facts.workspaceRoot}/${path}`;
  }
  return normalizePosix(absolute);
}

function normalizePosix(path: string): string {
  const segments: string[] = [];
  const unified = path.replace(/\\/g, "/");
  const drive = /^[A-Za-z]:/.test(unified) ? unified.slice(0, 2) : "";
  for (const segment of unified.slice(drive.length).split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return `${drive}/${segments.join("/")}`;
}

export function baseName(command: string): string {
  const slash = command.lastIndexOf("/");
  return slash >= 0 ? command.slice(slash + 1) : command;
}

export function collectStrings(value: unknown, depth: number): string[] {
  if (depth > 6) return [];
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap((item) => collectStrings(item, depth + 1));
  if (isRecord(value))
    return Object.values(value).flatMap((item) => collectStrings(item, depth + 1));
  return [];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
