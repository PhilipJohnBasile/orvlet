import type { UnparsedToolInput } from "@orvlet/contracts";
import type { RuntimeInputValidationIssue } from "./input-normalization.js";
import { levenshteinDistance } from "./levenshtein.js";
import {
  createCustomIssue,
  createInvalidFormatIssue,
  createInvalidValueIssue,
  createTooBigIssue,
  createTooSmallIssue,
  type ToolInputValidationIssue,
  type ToolInputValidationPath,
} from "./tool-input-validation-issues.js";
import type { ToolEntry } from "./types.js";

/** Maximum number of non-parameter issue lines listed after parameter issues. */
const MAX_OTHER_ISSUE_LINES = 20;
/** Maximum UTF-16 code units kept in a single non-parameter issue message. */
const MAX_OTHER_ISSUE_MESSAGE_LENGTH = 500;

/** Model-visible validation error when raw tool arguments could not be parsed as JSON. */
export function createUnparsedToolInputModelContent(
  toolName: string,
  unparsed: UnparsedToolInput,
): string {
  return [
    `<tool_use_error>InputValidationError: ${toolName} was called with input that could not be parsed as JSON.`,
    ...(unparsed.parseError ? [`JSON parse error: ${unparsed.parseError}`] : []),
    `You sent (first ${unparsed.preview.length} of ${unparsed.length} bytes): ${unparsed.preview}`,
    "Typical issues include unescaped backslashes in paths (prefer `/` or `\\\\`), raw control characters, or cut-off arguments. Nothing ran; retry with valid JSON.</tool_use_error>",
  ].join("\n");
}

export function createInitialInputValidationModelContent(
  entry: ToolEntry,
  jsonIssues: readonly ToolInputValidationIssue[],
  runtimeIssues: readonly RuntimeInputValidationIssue[] | undefined,
): string {
  const issues = projectInitialModelValidationIssues(entry.inputSchema, jsonIssues, runtimeIssues);
  const formatted = formatToolInputValidationError(entry.metadata.name, issues, entry.inputSchema);
  return `<tool_use_error>InputValidationError: ${formatted}</tool_use_error>`;
}

export function formatToolInputValidationError(
  toolName: string,
  issues: readonly ToolInputValidationIssue[],
  inputSchema?: ToolEntry["inputSchema"],
): string {
  const missingParameters = issues.filter(isMissingTypeIssue).map((issue) => formatValidationPath(issue.path));
  const unexpectedParameters = issues.flatMap((issue) =>
    issue.code === "unrecognized_keys"
      ? issue.keys.map((key) => ({
          parameter: formatValidationPath([...issue.path, key]),
          suggestion: suggestParameterName(inputSchema, issue.path, key),
        }))
      : [],
  );
  const wrongTypes = issues.flatMap((issue) =>
    issue.code !== "invalid_type" || issue.message.includes("received undefined")
      ? []
      : [{ expected: issue.expected, param: formatValidationPath(issue.path), received: issue.message.match(/received (\w+)/)?.[1] ?? "unknown" }],
  );

  const lines: string[] = [
    ...missingParameters.map((parameter) => `The required parameter \`${parameter}\` is missing`),
    ...unexpectedParameters.map(({ parameter, suggestion }) =>
      suggestion
        ? `An unexpected parameter \`${parameter}\` was provided (did you mean \`${suggestion}\`?)`
        : `An unexpected parameter \`${parameter}\` was provided`,
    ),
    ...wrongTypes.map(
      ({ expected, param, received }) =>
        `The parameter \`${param}\` type is expected as \`${expected}\` but provided as \`${received}\``,
    ),
  ];
  if (lines.length > 0) {
    // Retain enum/range/regex/custom/union issues alongside parameter issues so the model can fix all problems at once.
    const otherLines = issues.filter((issue) => !isParameterFormatterIssue(issue)).map(formatOtherIssue);
    lines.push(...otherLines.slice(0, MAX_OTHER_ISSUE_LINES));
    const unlisted = otherLines.length - MAX_OTHER_ISSUE_LINES;
    if (unlisted > 0) lines.push(`(${unlisted} more ${unlisted === 1 ? "issue" : "issues"} not listed)`);
    return `${toolName} failed due to the following ${lines.length > 1 ? "issues" : "issue"}:\n${lines.join("\n")}`;
  }

  return JSON.stringify(issues, (_key, value) => (typeof value === "bigint" ? value.toString() : value), 2) ?? "[]";
}

function suggestParameterName(
  inputSchema: ToolEntry["inputSchema"] | undefined,
  parentPath: ToolInputValidationPath,
  unexpectedKey: string,
): string | undefined {
  if (!inputSchema || unexpectedKey.length === 0) return undefined;
  const schemaNode = readSchemaAtPath(inputSchema, parentPath);
  if (!schemaNode || !isRecord(schemaNode.properties)) return undefined;
  const needleLower = unexpectedKey.toLowerCase();
  const matches: Array<{ candidate: string; lowerDistance: number; exactDistance: number }> = [];
  for (const candidate of Object.keys(schemaNode.properties)) {
    if (candidate === unexpectedKey) continue;
    const minLength = Math.min(unexpectedKey.length, candidate.length);
    const maxLength = Math.max(unexpectedKey.length, candidate.length);
    const lowerDistance = levenshteinDistance(needleLower, candidate.toLowerCase());
    // Tight cutoff: <= 3 edits and <= 40% of the longer name (exact case-fold only for 1-char names).
    if (minLength <= 1 ? lowerDistance > 0 : lowerDistance > 3 || lowerDistance * 5 > maxLength * 2) continue;
    matches.push({ candidate, lowerDistance, exactDistance: levenshteinDistance(unexpectedKey, candidate) });
  }
  matches.sort(
    (a, b) =>
      a.lowerDistance - b.lowerDistance ||
      a.exactDistance - b.exactDistance ||
      (a.candidate < b.candidate ? -1 : a.candidate > b.candidate ? 1 : 0),
  );
  const best = matches[0];
  return best ? formatValidationPath([...parentPath, best.candidate]) : undefined;
}

function formatOtherIssue(issue: ToolInputValidationIssue): string {
  const path = formatValidationPath(issue.path);
  const subject = path === "" ? "The input" : `The parameter \`${path}\``;
  const message = truncateIssueMessage(issue.message.replace(/^Invalid input(?:: |$)/u, ""));
  if (message !== "") return `${subject} is invalid: ${message}`;
  return issue.code === "invalid_union"
    ? `${subject} matches none of the accepted forms`
    : `${subject} is invalid`;
}

function truncateIssueMessage(message: string): string {
  if (message.length <= MAX_OTHER_ISSUE_MESSAGE_LENGTH) return message;
  let head = message.slice(0, MAX_OTHER_ISSUE_MESSAGE_LENGTH);
  const last = head.charCodeAt(head.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
  return `${head}\u2026 [+${message.length - head.length} chars]`;
}

function projectInitialModelValidationIssues(
  inputSchema: ToolEntry["inputSchema"],
  jsonIssues: readonly ToolInputValidationIssue[],
  runtimeIssues: readonly RuntimeInputValidationIssue[] | undefined,
): ToolInputValidationIssue[] {
  if (!runtimeIssues || runtimeIssues.length === 0) return [...jsonIssues];

  const expandedRuntimeIssues = expandRuntimeIssues(runtimeIssues, jsonIssues);
  const matchedRuntimeIssues = new Set<number>();
  const matchedJsonIssues = new Map<number, ToolInputValidationIssue>();
  const jsonProjection: ToolInputValidationIssue[] = [];
  const jsonProjectionIdentities = new Set<string>();

  // Match runtime issues one-to-one with JSON Schema issues so field order is preserved.
  for (const jsonIssue of jsonIssues) {
    const matchingRuntimeIndex = expandedRuntimeIssues.findIndex(
      (runtimeIssue, index) =>
        !matchedRuntimeIssues.has(index) && runtimeIssueMatchesJsonIssue(runtimeIssue, jsonIssue),
    );
    if (matchingRuntimeIndex < 0 && !isProviderOnlyStructuralIssue(jsonIssue, inputSchema)) {
      continue;
    }
    if (matchingRuntimeIndex >= 0) {
      matchedRuntimeIssues.add(matchingRuntimeIndex);
      matchedJsonIssues.set(matchingRuntimeIndex, jsonIssue);
    }
    pushUniqueIssue(jsonProjection, jsonProjectionIdentities, jsonIssue);
  }

  // Keep JSON projection ordering when parameter issues exist and append unmatched runtime-only issues.
  if (jsonProjection.some(isParameterFormatterIssue)) {
    for (const [index, runtimeIssue] of expandedRuntimeIssues.entries()) {
      if (matchedRuntimeIssues.has(index)) continue;
      const issue = canonicalizeRuntimeOnlyIssue(runtimeIssue, inputSchema);
      if (issue) pushUniqueIssue(jsonProjection, jsonProjectionIdentities, issue);
    }
    return jsonProjection;
  }

  const runtimeProjection: ToolInputValidationIssue[] = [];
  const runtimeProjectionIdentities = new Set<string>();
  for (const [index, runtimeIssue] of expandedRuntimeIssues.entries()) {
    const issue =
      matchedJsonIssues.get(index) ?? canonicalizeRuntimeOnlyIssue(runtimeIssue, inputSchema);
    if (issue) pushUniqueIssue(runtimeProjection, runtimeProjectionIdentities, issue);
  }

  // Fall back to full JSON Schema issues if runtime schema produced no readable issues.
  return runtimeProjection.length > 0
    ? orderRuntimeFallbackIssues(runtimeProjection)
    : [...jsonIssues];
}

function pushUniqueIssue(
  target: ToolInputValidationIssue[],
  identities: Set<string>,
  issue: ToolInputValidationIssue,
): void {
  const identity = `${issue.code}:${JSON.stringify(issue.path)}:${issue.message}`;
  if (identities.has(identity)) return;
  identities.add(identity);
  target.push(issue);
}

function isParameterFormatterIssue(issue: ToolInputValidationIssue): boolean {
  return issue.code === "invalid_type" || issue.code === "unrecognized_keys";
}

function orderRuntimeFallbackIssues(
  issues: readonly ToolInputValidationIssue[],
): ToolInputValidationIssue[] {
  const ordered = [...issues];
  // Move outer array bound issues after descendant element issues.
  for (let issueIndex = ordered.length - 1; issueIndex >= 0; issueIndex -= 1) {
    const issue = ordered[issueIndex];
    if (!issue || !isArrayBoundIssue(issue)) continue;
    let lastDescendantIndex = -1;
    for (let i = ordered.length - 1; i > issueIndex; i -= 1) {
      const candidate = ordered[i];
      if (candidate && isStrictDescendantPath(candidate.path, issue.path)) {
        lastDescendantIndex = i;
        break;
      }
    }
    if (lastDescendantIndex < 0) continue;
    ordered.splice(issueIndex, 1);
    ordered.splice(lastDescendantIndex, 0, issue);
  }
  return ordered;
}

function isArrayBoundIssue(
  issue: ToolInputValidationIssue,
): issue is Extract<ToolInputValidationIssue, { code: "too_big" | "too_small" }> {
  return (issue.code === "too_big" || issue.code === "too_small") && issue.origin === "array";
}

function isStrictDescendantPath(
  candidate: ToolInputValidationPath,
  parent: ToolInputValidationPath,
): boolean {
  return (
    candidate.length > parent.length &&
    parent.every((segment, index) => candidate[index] === segment)
  );
}

function expandRuntimeIssues(
  runtimeIssues: readonly RuntimeInputValidationIssue[],
  jsonIssues: readonly ToolInputValidationIssue[],
): RuntimeInputValidationIssue[] {
  const expanded: RuntimeInputValidationIssue[] = [];
  for (const issue of runtimeIssues) {
    const hasJsonUnion = jsonIssues.some((jsonIssue) =>
      runtimeIssueMatchesJsonIssue(issue, jsonIssue),
    );
    const unionIssues = hasJsonUnion ? [] : readRuntimeUnionIssues(issue);
    if (unionIssues.length > 0) expanded.push(...expandRuntimeIssues(unionIssues, jsonIssues));
    else expanded.push(issue);
  }
  return expanded;
}

function readRuntimeUnionIssues(issue: RuntimeInputValidationIssue): RuntimeInputValidationIssue[] {
  if (issue.code !== "invalid_union" || !Array.isArray(issue.unionErrors)) return [];
  return issue.unionErrors.flatMap((unionError) =>
    isRecord(unionError) && Array.isArray(unionError.issues)
      ? unionError.issues.filter((nested): nested is RuntimeInputValidationIssue => isRecord(nested))
      : [],
  );
}

function runtimeIssueMatchesJsonIssue(
  runtimeIssue: RuntimeInputValidationIssue,
  jsonIssue: ToolInputValidationIssue,
): boolean {
  const runtimePath = readRuntimeIssuePath(runtimeIssue);
  if (!runtimePath || !sameValidationPath(runtimePath, jsonIssue.path)) return false;
  if (normalizeRuntimeIssueCode(runtimeIssue.code) === jsonIssue.code) return true;
  // Missing enum/literal fields may arrive as invalid_type/undefined from runtime parsers and invalid_value from JSON Schema.
  return (
    runtimeIssue.code === "invalid_type" &&
    runtimeIssue.received === "undefined" &&
    jsonIssue.code === "invalid_value"
  );
}

function canonicalizeRuntimeOnlyIssue(
  issue: RuntimeInputValidationIssue,
  inputSchema: ToolEntry["inputSchema"],
): ToolInputValidationIssue | undefined {
  const path = readRuntimeIssuePath(issue);
  if (!path || typeof issue.code !== "string") return undefined;
  switch (issue.code) {
    case "custom":
      return createCustomIssue(readRuntimeIssueMessage(issue), path);
    case "invalid_format":
      return createInvalidFormatIssue(
        typeof issue.format === "string" ? issue.format : "regex",
        readRuntimeIssueMessage(issue),
        path,
        {
          ...(issue.origin === "string" ? { origin: "string" } : {}),
          ...(typeof issue.pattern === "string" ? { pattern: issue.pattern } : {}),
        },
      );
    case "invalid_string":
      return canonicalizeRuntimeStringIssue(issue, path, inputSchema);
    case "invalid_value":
      return Array.isArray(issue.values) ? createInvalidValueIssue(issue.values, path) : undefined;
    case "too_big": {
      const origin = readRuntimeIssueOrigin(issue);
      return origin && typeof issue.maximum === "number"
        ? createTooBigIssue(origin, issue.maximum, path, {
            exact: issue.exact === true,
            inclusive: issue.inclusive !== false,
          })
        : undefined;
    }
    case "too_small": {
      const origin = readRuntimeIssueOrigin(issue);
      return origin && typeof issue.minimum === "number"
        ? createTooSmallIssue(origin, issue.minimum, path, {
            exact: issue.exact === true,
            inclusive: issue.inclusive !== false,
          })
        : undefined;
    }
    default:
      return undefined;
  }
}

function canonicalizeRuntimeStringIssue(
  issue: RuntimeInputValidationIssue,
  path: ToolInputValidationPath,
  inputSchema: ToolEntry["inputSchema"],
): ToolInputValidationIssue | undefined {
  if (issue.validation === "url") {
    const message = issue.message === "Invalid url" ? "Invalid URL" : readRuntimeIssueMessage(issue);
    return createInvalidFormatIssue("url", message, path);
  }
  if (issue.validation !== "regex") return undefined;
  const schemaNode = readSchemaAtPath(inputSchema, path);
  const pattern = typeof schemaNode?.pattern === "string" ? `/${schemaNode.pattern}/` : undefined;
  const message =
    issue.message === "Invalid" && pattern
      ? `Invalid string: must match pattern ${pattern}`
      : readRuntimeIssueMessage(issue);
  return createInvalidFormatIssue("regex", message, path, { origin: "string", pattern });
}

function isProviderOnlyStructuralIssue(
  issue: ToolInputValidationIssue,
  inputSchema: ToolEntry["inputSchema"],
): boolean {
  if (issue.code === "unrecognized_keys") return true;
  if (!isMissingTypeIssue(issue)) return false;
  const schemaNode = readSchemaAtPath(inputSchema, issue.path);
  return !schemaNode || !Object.prototype.hasOwnProperty.call(schemaNode, "default");
}

function isMissingTypeIssue(
  issue: ToolInputValidationIssue,
): issue is Extract<ToolInputValidationIssue, { code: "invalid_type" }> {
  return issue.code === "invalid_type" && issue.message.includes("received undefined");
}

function readRuntimeIssueOrigin(issue: RuntimeInputValidationIssue): "array" | "number" | "string" | undefined {
  const candidate = issue.origin ?? issue.type;
  return candidate === "array" || candidate === "number" || candidate === "string" ? candidate : undefined;
}

function readRuntimeIssueMessage(issue: RuntimeInputValidationIssue): string {
  return typeof issue.message === "string" ? issue.message : "Invalid input";
}

function readRuntimeIssuePath(issue: RuntimeInputValidationIssue): ToolInputValidationPath | undefined {
  if (!Array.isArray(issue.path) || !issue.path.every((s) => typeof s === "string" || typeof s === "number")) {
    return undefined;
  }
  return [...issue.path];
}

function normalizeRuntimeIssueCode(code: unknown): string | undefined {
  if (code === "invalid_enum_value" || code === "invalid_literal") return "invalid_value";
  if (code === "invalid_string") return "invalid_format";
  return typeof code === "string" ? code : undefined;
}

function sameValidationPath(left: ToolInputValidationPath, right: ToolInputValidationPath): boolean {
  return left.length === right.length && left.every((segment, index) => segment === right[index]);
}

function readSchemaAtPath(
  schema: ToolEntry["inputSchema"],
  path: ToolInputValidationPath,
): Record<string, unknown> | undefined {
  let current: unknown = schema;
  for (const segment of path) {
    if (!isRecord(current)) return undefined;
    if (typeof segment === "number") {
      current = current.items;
      continue;
    }
    if (!isRecord(current.properties)) return undefined;
    current = current.properties[segment];
  }
  return isRecord(current) ? current : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatValidationPath(path: ToolInputValidationPath): string {
  return path.reduce<string>((formatted, segment, index) => {
    if (typeof segment === "number") return `${formatted}[${segment.toString()}]`;
    return index === 0 ? segment : `${formatted}.${segment}`;
  }, "");
}
