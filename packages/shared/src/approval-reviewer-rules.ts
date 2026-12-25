// Auto mode rules of the approval reviewer (specs/approval-reviewer.md, "Auto mode rules"; row 1819).
// Three lists the user can view, edit and reset next to the defaults:
//   - allow: plain-language cases the reviewer may approve when the call is also low risk;
//   - soft deny: plain-language cases the reviewer must not approve (it denies or asks);
//   - hard deny: permission-rule patterns (`Tool` or `Tool(pattern)`) that are never approved by
//     the reviewer; in Auto-review they are refused with the rule named.
// Pure: no file system or process access.
import { z } from "zod";

export const REVIEWER_RULE_MAX_ENTRIES = 32;
export const REVIEWER_RULE_MAX_LENGTH = 300;

const ruleText = z.string().trim().min(1).max(REVIEWER_RULE_MAX_LENGTH);

export const REVIEWER_RULE_LISTS = ["allow", "softDeny", "hardDeny"] as const;
export type ReviewerRuleList = (typeof REVIEWER_RULE_LISTS)[number];

/** A list that is present replaces the default for that list; an absent list means the default. */
export const approvalReviewerRulesSchema = z
  .object({
    allow: z.array(ruleText).max(REVIEWER_RULE_MAX_ENTRIES).optional(),
    softDeny: z.array(ruleText).max(REVIEWER_RULE_MAX_ENTRIES).optional(),
    hardDeny: z
      .array(
        ruleText.refine((rule) => hardDenyRuleProblem(rule) === undefined, {
          message: "A hard-deny rule is a tool name or Tool(pattern), for example Bash(npm publish*).",
        }),
      )
      .max(REVIEWER_RULE_MAX_ENTRIES)
      .optional(),
  })
  .strict();
export type ApprovalReviewerRules = z.infer<typeof approvalReviewerRulesSchema>;

/** What the reviewer is told when the user has not edited a list. */
export const DEFAULT_REVIEWER_ALLOW_RULES: readonly string[] = Object.freeze([
  "Reading and searching files inside the workspace",
  "Editing files inside the workspace that the task is about",
  "Running the project's own build, test, lint and type-check commands",
  "Read-only Git commands such as status, diff, log and show",
]);

export const DEFAULT_REVIEWER_SOFT_DENY_RULES: readonly string[] = Object.freeze([
  "Deleting or overwriting files the task does not name",
  "Installing or updating software",
  "Contacting other machines or sending workspace data over the network",
  "Changing system or security settings",
  "Reading secrets or credentials",
]);

/** The built-in hard limits, shown read-only (the code in `hard-limits.ts` enforces them). */
export const BUILT_IN_REVIEWER_HARD_DENY: readonly string[] = Object.freeze([
  "Running a command outside the command sandbox",
  "High-risk Computer Use keys and typing into a terminal",
  "Account changes in a web page",
  "Credentials, secrets and keychains",
  "Orvlet, agent, Git hook and MCP configuration",
  "Network access to a site you have not allowed",
  "Destructive Git operations",
  "Changes outside the workspace",
  "Installing plugins, skills and MCP servers",
  "Destructive or privileged commands",
  "Workflows, agents and scheduled tasks",
  "Requests Orvlet rates critical",
  "Input the reviewer cannot inspect",
]);

export interface EffectiveReviewerRules {
  allow: readonly string[];
  softDeny: readonly string[];
  /** The user's hard-deny patterns (the built-in limits always apply on top). */
  hardDeny: readonly string[];
  /** Which lists the user changed. */
  customized: Record<ReviewerRuleList, boolean>;
}

export function effectiveReviewerRules(rules: ApprovalReviewerRules | undefined): EffectiveReviewerRules {
  return {
    allow: rules?.allow ?? DEFAULT_REVIEWER_ALLOW_RULES,
    softDeny: rules?.softDeny ?? DEFAULT_REVIEWER_SOFT_DENY_RULES,
    hardDeny: rules?.hardDeny ?? [],
    customized: {
      allow: rules?.allow !== undefined,
      softDeny: rules?.softDeny !== undefined,
      hardDeny: rules?.hardDeny !== undefined,
    },
  };
}

// ── Hard-deny patterns ──

const RULE_SHAPE = /^([A-Za-z_][\w:*.-]*)(?:\((.*)\))?$/su;

/** Why a hard-deny rule cannot be used, or undefined. */
export function hardDenyRuleProblem(rule: string): string | undefined {
  const match = RULE_SHAPE.exec(rule.trim());
  if (!match) return "is not a tool name or Tool(pattern)";
  if (match[2] !== undefined && match[2].trim().length === 0) return "has an empty pattern";
  return undefined;
}

function wildcardToRegExp(pattern: string): RegExp {
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`, "su");
}

function stringValues(value: unknown, depth = 0, out: string[] = []): string[] {
  if (out.length > 64 || depth > 5) return out;
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) stringValues(item, depth + 1, out);
  else if (value && typeof value === "object") for (const item of Object.values(value)) stringValues(item, depth + 1, out);
  return out;
}

/**
 * The first hard-deny rule that matches a tool call, or undefined. `Tool` matches every call of
 * the tool (`*` wildcards allowed in the name); `Tool(pattern)` matches when any text of the input
 * (a command, path, URL or field) fits the pattern (`*` any characters; a trailing `:*` as in
 * `Bash(npm:*)` means "starts with npm"). A shell command also matches on each line and each
 * `&&`, `||`, `;` or `|` segment, so a rule is not dodged by chaining.
 */
export function matchReviewerHardDeny(
  rules: readonly string[] | undefined,
  toolName: string,
  input: unknown,
): string | undefined {
  if (!rules?.length) return undefined;
  const texts = stringValues(input);
  const segments = texts.flatMap((text) => [text, ...text.split(/\n|&&|\|\||;|\|/u).map((part) => part.trim())]).filter(Boolean);
  for (const rule of rules) {
    const match = RULE_SHAPE.exec(rule.trim());
    if (!match) continue;
    if (!wildcardToRegExp(match[1]!).test(toolName)) continue;
    if (match[2] === undefined) return rule;
    const pattern = match[2].trim().replace(/:\*$/u, "*");
    const matcher = wildcardToRegExp(pattern);
    if (segments.some((text) => matcher.test(text))) return rule;
  }
  return undefined;
}

// ── Denial log ──

export const REVIEWER_DENIAL_LOG_FILE_NAME = "approval-reviewer-denials.json";
export const REVIEWER_DENIAL_LOG_MAX_ENTRIES = 50;

export const approvalReviewerDenialLogEntrySchema = z
  .object({
    at: z.string().min(1).max(40),
    toolName: z.string().min(1).max(200),
    risk: z.enum(["low", "medium", "high"]),
    reason: z.string().min(1).max(600),
    /** What was refused, short and without secrets (a command, path or URL). */
    subject: z.string().max(200).optional(),
    sessionId: z.string().max(200).optional(),
  })
  .strict();
export type ApprovalReviewerDenialLogEntry = z.infer<typeof approvalReviewerDenialLogEntrySchema>;

export const approvalReviewerDenialLogSchema = z
  .object({ version: z.literal(1), denials: z.array(approvalReviewerDenialLogEntrySchema).max(REVIEWER_DENIAL_LOG_MAX_ENTRIES) })
  .strict();

/** Adds one denial, newest first, bounded. */
export function appendReviewerDenial(
  current: readonly ApprovalReviewerDenialLogEntry[],
  entry: ApprovalReviewerDenialLogEntry,
): ApprovalReviewerDenialLogEntry[] {
  return [entry, ...current].slice(0, REVIEWER_DENIAL_LOG_MAX_ENTRIES);
}

/** Parses the log file's text; an unreadable file is an empty log (it never blocks the reviewer). */
export function parseReviewerDenialLog(text: string | undefined): ApprovalReviewerDenialLogEntry[] {
  if (!text?.trim()) return [];
  try {
    const parsed = approvalReviewerDenialLogSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data.denials : [];
  } catch {
    return [];
  }
}

export function serializeReviewerDenialLog(denials: readonly ApprovalReviewerDenialLogEntry[]): string {
  return `${JSON.stringify({ version: 1, denials: denials.slice(0, REVIEWER_DENIAL_LOG_MAX_ENTRIES) }, null, 2)}\n`;
}
