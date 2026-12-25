/**
 * Approval reviewer settings, verdict and state shared by the agent runtime (which runs the
 * reviewer), the Host (which writes the settings file) and the renderer (which shows and edits
 * them). The behavior is specified in specs/approval-reviewer.md.
 *
 * This module is pure: no file system or process access, so it is safe in every environment.
 */
import { z } from "zod";
import {
  approvalReviewerRulesSchema,
  type ApprovalReviewerDenialLogEntry,
} from "./approval-reviewer-rules.js";

export const APPROVAL_REVIEWER_SETTINGS_VERSION = 1;

/** File name inside `~/.orvlet/cli/` on the machine where the agent runs. */
export const APPROVAL_REVIEWER_SETTINGS_FILE_NAME = "approval-reviewer.json";

/** Path segments below the user's home folder. */
export const APPROVAL_REVIEWER_SETTINGS_PATH_SEGMENTS = [
  ".orvlet",
  "cli",
  APPROVAL_REVIEWER_SETTINGS_FILE_NAME,
] as const;

/** Query source of the reviewer's model request; never a conversation row. */
export const APPROVAL_REVIEW_QUERY_SOURCE = "approval_review";

export const APPROVAL_REVIEWER_DEFAULT_TIMEOUT_MS = 20_000;
export const APPROVAL_REVIEWER_MIN_TIMEOUT_MS = 5_000;
export const APPROVAL_REVIEWER_MAX_TIMEOUT_MS = 120_000;
export const APPROVAL_REVIEWER_MAX_REASON_LENGTH = 500;
export const APPROVAL_REVIEWER_DENIAL_LIMIT = 3;

export const approvalReviewerModeSchema = z.enum(["off", "suggest", "auto_low_risk", "auto_review"]);
export type ApprovalReviewerMode = z.infer<typeof approvalReviewerModeSchema>;
export type ApprovalReviewerActiveMode = Exclude<ApprovalReviewerMode, "off">;

const timeoutMsSchema = z
  .number()
  .int()
  .min(APPROVAL_REVIEWER_MIN_TIMEOUT_MS)
  .max(APPROVAL_REVIEWER_MAX_TIMEOUT_MS);

/** Shell policy (adversary mode): review every shell command against the user's policy. */
export const approvalReviewerShellPolicySchema = z.enum(["off", "review"]);
export type ApprovalReviewerShellPolicy = z.infer<typeof approvalReviewerShellPolicySchema>;

/** Plain-language policy file next to the settings file (user level only). */
export const APPROVAL_REVIEWER_POLICY_FILE_NAME = "reviewer-policy.md";
export const APPROVAL_REVIEWER_POLICY_PATH_SEGMENTS = [
  ".orvlet",
  "cli",
  APPROVAL_REVIEWER_POLICY_FILE_NAME,
] as const;
export const APPROVAL_REVIEWER_POLICY_MAX_CHARS = 8_000;
/** Query source of a shell policy review; never a conversation row. */
export const SHELL_POLICY_REVIEW_QUERY_SOURCE = "shell_policy_review";
export const APPROVAL_REVIEWER_MAX_INSTRUCTIONS_LENGTH = 2_000;
export const APPROVAL_REVIEWER_MAX_ENV_NOTES_LENGTH = 2_000;
/** The user's own guidance for the reviewer; it never lifts a hard limit. */
const instructionsSchema = z.string().trim().min(1).max(APPROVAL_REVIEWER_MAX_INSTRUCTIONS_LENGTH);
const environmentNotesRecordSchema = z.record(
  z.string().trim().min(1),
  z.string().trim().min(1).max(APPROVAL_REVIEWER_MAX_ENV_NOTES_LENGTH),
);
const dismissedEnvironmentSetupRecordSchema = z.record(z.string().trim().min(1), z.boolean());

export const approvalReviewerSettingsSchema = z
  .object({
    version: z.literal(APPROVAL_REVIEWER_SETTINGS_VERSION),
    mode: approvalReviewerModeSchema,
    timeoutMs: timeoutMsSchema.optional(),
    shellPolicy: approvalReviewerShellPolicySchema.optional(),
    instructions: instructionsSchema.optional(),
    /** Per-workspace-identity environment notes reviewed and saved by the user (row 1701). */
    environmentNotesByWorkspace: environmentNotesRecordSchema.optional(),
    /** Per-workspace-identity dismissal of the one-minute environment setup banner (row 1701). */
    dismissedEnvironmentSetupByWorkspace: dismissedEnvironmentSetupRecordSchema.optional(),
    /** Auto mode rules edited by the user (row 1819); an absent list means the default. */
    rules: approvalReviewerRulesSchema.optional(),
  })
  .strict();
export type ApprovalReviewerSettings = z.infer<typeof approvalReviewerSettingsSchema>;

export const DEFAULT_APPROVAL_REVIEWER_SETTINGS: ApprovalReviewerSettings = Object.freeze({
  version: APPROVAL_REVIEWER_SETTINGS_VERSION,
  mode: "off",
}) as ApprovalReviewerSettings;

/** Renderer → Host update; the Host validates it again before writing. */
export const approvalReviewerSettingsUpdateSchema = z
  .object({
    mode: approvalReviewerModeSchema,
    timeoutMs: timeoutMsSchema.optional(),
    /** Omitted: the stored value is kept. */
    shellPolicy: approvalReviewerShellPolicySchema.optional(),
    /** Omitted: the policy file is not touched. Empty text removes the policy. */
    policyText: z.string().max(APPROVAL_REVIEWER_POLICY_MAX_CHARS).optional(),
    instructions: instructionsSchema.optional(),
    /** Per-workspace-identity environment notes patch (empty string removes a workspace's notes). */
    environmentNotesByWorkspace: z
      .record(z.string().trim().min(1), z.string().max(APPROVAL_REVIEWER_MAX_ENV_NOTES_LENGTH))
      .optional(),
    dismissedEnvironmentSetupByWorkspace: dismissedEnvironmentSetupRecordSchema.optional(),
    /** Omitted: kept. An object replaces the rules (a missing list is the default); null resets all lists to the defaults. */
    rules: approvalReviewerRulesSchema.nullable().optional(),
  })
  .strict();
export type ApprovalReviewerSettingsUpdate = z.infer<typeof approvalReviewerSettingsUpdateSchema>;

export interface ApprovalReviewerSettingsView {
  filePath: string;
  settings: ApprovalReviewerSettings;
  /** Present when the file exists but cannot be read or is invalid; the reviewer is then off. */
  error?: string;
  /** The shell policy file (absent on hosts that predate the shell policy). */
  policy?: ApprovalReviewerPolicyView;
  /** The auto-mode refusals logged on this machine, newest first (row 1819). */
  recentDenials?: ApprovalReviewerDenialLogEntry[];
}

export interface ApprovalReviewerPolicyView {
  filePath: string;
  text: string;
  /** Present when the file exists but cannot be read or is too long; the policy is then not applied. */
  error?: string;
}

export type ParseApprovalReviewerPolicyResult =
  | { ok: true; text: string }
  | { ok: false; error: string };

/** Validates the policy file's text. Missing or blank text is an empty policy (nothing applies). */
export function parseApprovalReviewerPolicyText(
  text: string | undefined,
): ParseApprovalReviewerPolicyResult {
  const trimmed = (text ?? "").trim();
  if (trimmed.length > APPROVAL_REVIEWER_POLICY_MAX_CHARS) {
    return {
      ok: false,
      error: `The shell policy is ${trimmed.length.toLocaleString("en-US")} characters long; the limit is ${APPROVAL_REVIEWER_POLICY_MAX_CHARS.toLocaleString("en-US")}.`,
    };
  }
  if (trimmed.includes("\u0000")) {
    return { ok: false, error: "The shell policy contains a NUL character." };
  }
  return { ok: true, text: trimmed };
}

/** Whether shell commands are reviewed: the switch is on and the policy has text. */
export function isShellPolicyReviewActive(
  settings: ApprovalReviewerSettings,
  policyText: string | undefined,
): boolean {
  return settings.shellPolicy === "review" && Boolean(policyText?.trim());
}

export type ParseApprovalReviewerSettingsResult =
  | { ok: true; settings: ApprovalReviewerSettings }
  | { ok: false; error: string };

export function parseApprovalReviewerSettingsText(
  text: string | undefined,
): ParseApprovalReviewerSettingsResult {
  if (text === undefined || text.trim().length === 0) {
    return { ok: true, settings: DEFAULT_APPROVAL_REVIEWER_SETTINGS };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      error: `The approval reviewer settings file is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  const parsed = approvalReviewerSettingsSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.length ? issue.path.join(".") : "<root>";
    return {
      ok: false,
      error: `The approval reviewer settings file is invalid at ${path}: ${issue?.message ?? "unknown error"}`,
    };
  }
  return { ok: true, settings: parsed.data };
}

export function serializeApprovalReviewerSettings(settings: ApprovalReviewerSettings): string {
  return `${JSON.stringify(approvalReviewerSettingsSchema.parse(settings), null, 2)}\n`;
}

export function resolveApprovalReviewerTimeoutMs(settings: ApprovalReviewerSettings): number {
  return settings.timeoutMs ?? APPROVAL_REVIEWER_DEFAULT_TIMEOUT_MS;
}

// ── Verdict ──

export const approvalReviewerRiskSchema = z.enum(["low", "medium", "high"]);
export type ApprovalReviewerRisk = z.infer<typeof approvalReviewerRiskSchema>;

/** The only shape a reviewer reply may have. Extra keys, prose or empty reasons are invalid. */
export const approvalReviewerVerdictSchema = z
  .object({
    decision: z.enum(["approve", "deny", "escalate"]),
    risk: approvalReviewerRiskSchema,
    reason: z.string().trim().min(1).max(APPROVAL_REVIEWER_MAX_REASON_LENGTH),
  })
  .strict();
export type ApprovalReviewerVerdict = z.infer<typeof approvalReviewerVerdictSchema>;

// ── Shell policy verdict ──

/** The only shape a shell policy reply may have. */
export const shellPolicyVerdictSchema = z
  .object({
    decision: z.enum(["allow", "block"]),
    reason: z.string().trim().min(1).max(APPROVAL_REVIEWER_MAX_REASON_LENGTH),
  })
  .strict();
export type ShellPolicyVerdict = z.infer<typeof shellPolicyVerdictSchema>;

export const SHELL_POLICY_BLOCKED_REASON_PREFIX = "Blocked by your shell policy";

export function formatShellPolicyBlockedReason(reason: string): string {
  return `${SHELL_POLICY_BLOCKED_REASON_PREFIX}: ${reason}`;
}

// ── Hard limits ──

export const APPROVAL_REVIEWER_HARD_LIMIT_LABELS = {
  leave_sandbox: "Running a command outside the command sandbox",
  computer_use_high_risk:
    "A Computer Use key that quits, closes, deletes or locks, or typing into a terminal",
  account_change: "Account changes in a web page, such as typing or changing a password",
  credentials: "Credentials, secrets or keychains",
  agent_configuration: "Orvlet, agent, Git hook or MCP configuration",
  network_egress: "Network access to a site you have not allowed",
  destructive_git: "A destructive Git operation",
  outside_workspace: "Changes outside the workspace",
  plugin_install: "Installing plugins, skills or MCP servers",
  mcp_tool: "A tool from an MCP server",
  privileged_command: "A destructive or privileged command",
  workflows_and_schedules: "Workflows, agents or scheduled tasks",
  critical_risk: "A request Orvlet rates critical",
  uninspectable: "Input the reviewer cannot inspect",
  user_rule: "A hard-deny rule you set for Auto mode",
} as const;

export type ApprovalReviewerHardLimitCategory = keyof typeof APPROVAL_REVIEWER_HARD_LIMIT_LABELS;

export const APPROVAL_REVIEWER_HARD_LIMIT_CATEGORIES = Object.keys(
  APPROVAL_REVIEWER_HARD_LIMIT_LABELS,
) as ApprovalReviewerHardLimitCategory[];

export const approvalReviewerHardLimitCategorySchema = z.enum(
  APPROVAL_REVIEWER_HARD_LIMIT_CATEGORIES as [
    ApprovalReviewerHardLimitCategory,
    ...ApprovalReviewerHardLimitCategory[],
  ],
);

// ── State shown on a pending permission request ──

export const approvalReviewerEscalationCauseSchema = z.enum([
  "hard_limit",
  "invalid_response",
  "timeout",
  "model_error",
  "disagreement",
  "settings_changed",
  "missing_context",
]);
export type ApprovalReviewerEscalationCause = z.infer<typeof approvalReviewerEscalationCauseSchema>;

const activeModeSchema = approvalReviewerModeSchema.exclude(["off"]);

export const approvalReviewerStateSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("reviewing"), mode: activeModeSchema }),
  z.object({
    status: z.literal("recommendation"),
    mode: activeModeSchema,
    verdict: approvalReviewerVerdictSchema,
  }),
  z.object({
    status: z.literal("escalated"),
    mode: activeModeSchema,
    cause: approvalReviewerEscalationCauseSchema,
    category: approvalReviewerHardLimitCategorySchema.optional(),
    verdict: approvalReviewerVerdictSchema.optional(),
  }),
  z.object({ status: z.literal("paused"), cause: z.literal("denial_limit").optional() }),
]);
export type ApprovalReviewerState = z.infer<typeof approvalReviewerStateSchema>;

/** Recorded on a request the reviewer approved; only a low-risk verdict can approve. */
export const approvalReviewerApprovalSchema = z
  .object({
    risk: z.literal("low"),
    reason: z.string().trim().min(1).max(APPROVAL_REVIEWER_MAX_REASON_LENGTH),
  })
  .strict();
export type ApprovalReviewerApproval = z.infer<typeof approvalReviewerApprovalSchema>;

/** A refusal issued by the registry, never a user's answer or a permission grant. */
export const approvalReviewerDenialSchema = z
  .object({
    risk: z.enum(["medium", "high"]),
    reason: z.string().trim().min(1).max(APPROVAL_REVIEWER_MAX_REASON_LENGTH),
    paused: z.literal(true).optional(),
  })
  .strict();
export type ApprovalReviewerDenial = z.infer<typeof approvalReviewerDenialSchema>;

export function formatApprovalReviewerDenialReason(denial: ApprovalReviewerDenial): string {
  return `Denied by auto-review (${denial.risk} risk): ${denial.reason} The action was not run. ${
    denial.paused
      ? "Auto-review paused after three refusals. Stop retrying and ask the user how to proceed."
      : "Choose a safer approach within the user's authorization; do not retry the refused action unchanged."
  }`;
}

export const APPROVAL_REVIEWER_APPROVED_REASON_PREFIX = "Approved by reviewer";

/** The recorded resolution reason of a reviewer approval. Never "Approved once" or Full access. */
export function formatApprovalReviewerApprovalReason(approval: ApprovalReviewerApproval): string {
  return `${APPROVAL_REVIEWER_APPROVED_REASON_PREFIX} (${approval.risk} risk): ${approval.reason}`;
}

// ── One-minute environment setup (row 1701) ──

export interface ReviewerEnvironmentScanFacts {
  remotes?: readonly string[];
  defaultBranch?: string;
  packageManager?: string;
  scripts?: {
    build?: string;
    test?: string;
    lint?: string;
    typecheck?: string;
    dev?: string;
  };
  trustedFolders?: readonly string[];
  generatedFolders?: readonly string[];
  localDevHostsAndPorts?: readonly string[];
  toolchains?: readonly string[];
  allowedCommands?: readonly string[];
}

export function resolveReviewerWorkspaceKey(ref?: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}): string {
  return ref?.workspaceIdentity?.trim() || ref?.workspacePath?.trim() || "default";
}

export function shouldShowReviewerEnvironmentSetupBanner(
  settings: ApprovalReviewerSettings | undefined,
  workspaceKey: string,
): boolean {
  if (!settings) return false;
  if (settings.mode !== "auto_low_risk" && settings.mode !== "auto_review") return false;
  const key = workspaceKey.trim() || "default";
  if (settings.dismissedEnvironmentSetupByWorkspace?.[key]) return false;
  return !settings.environmentNotesByWorkspace?.[key]?.trim();
}

function stripUrlCredentials(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    parsed.username = "";
    parsed.password = "";
    return parsed.toString().replace(/\/$/u, "");
  } catch {
    return trimmed.replace(/^[^@\s]+@/u, "");
  }
}

const SECRET_TOKEN_RE =
  /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._~+/-]+=*|[A-Za-z0-9+/]{32,}={0,2})\b/gu;

function sanitizeNoteToken(value: string): string {
  return stripUrlCredentials(value).replace(SECRET_TOKEN_RE, "[REDACTED]").replace(/\s+/gu, " ").trim();
}

/**
 * Drafts plain-language environment notes for the approval reviewer from read-only workspace facts
 * (row 1701). Never includes credentials or file contents beyond script/folder/toolchain names.
 */
export function draftReviewerEnvironmentNotes(facts: ReviewerEnvironmentScanFacts): string {
  const lines: string[] = [];
  const remotes = (facts.remotes ?? []).map(sanitizeNoteToken).filter(Boolean).slice(0, 4);
  const branch = facts.defaultBranch ? sanitizeNoteToken(facts.defaultBranch) : "";
  if (remotes.length > 0 || branch) {
    const remotePart = remotes.length > 0 ? `Git remotes: ${remotes.join(", ")}` : "";
    const branchPart = branch ? `default branch: ${branch}` : "";
    lines.push(`${[remotePart, branchPart].filter(Boolean).join("; ")}.`);
  }

  const pm = facts.packageManager ? sanitizeNoteToken(facts.packageManager) : "";
  const routineCmds: string[] = [];
  const runPrefix = pm ? (pm.startsWith("pnpm") ? "pnpm" : pm.startsWith("yarn") ? "yarn" : "npm run") : "npm run";
  if (facts.scripts?.test) routineCmds.push(`\`${runPrefix === "npm run" ? "npm test" : `${runPrefix} test`}\``);
  if (facts.scripts?.build) routineCmds.push(`\`${runPrefix} build\``);
  if (facts.scripts?.lint) routineCmds.push(`\`${runPrefix} lint\``);
  if (facts.scripts?.typecheck) routineCmds.push(`\`${runPrefix} typecheck\``);
  if (pm || routineCmds.length > 0) {
    const pmPart = pm ? `Package manager: ${pm}` : "";
    const cmdPart = routineCmds.length > 0 ? `${routineCmds.join(", ")} are routine commands here` : "";
    lines.push(`${[pmPart, cmdPart].filter(Boolean).join("; ")}.`);
  }

  const generated = (facts.generatedFolders ?? []).map(sanitizeNoteToken).filter(Boolean).slice(0, 8);
  if (generated.length > 0) {
    lines.push(`Generated and disposable folders: ${generated.join(", ")}.`);
  }

  const trusted = (facts.trustedFolders ?? []).map(sanitizeNoteToken).filter(Boolean).slice(0, 6);
  if (trusted.length > 0) {
    lines.push(`Trusted workspace folders: ${trusted.join(", ")}.`);
  }

  const devHosts = (facts.localDevHostsAndPorts ?? []).map(sanitizeNoteToken).filter(Boolean).slice(0, 6);
  if (devHosts.length > 0) {
    lines.push(`Local dev hosts and ports: ${devHosts.join(", ")}.`);
  }

  const toolchains = (facts.toolchains ?? []).map(sanitizeNoteToken).filter(Boolean).slice(0, 6);
  if (toolchains.length > 0) {
    lines.push(`Installed toolchains: ${toolchains.join(", ")}.`);
  }

  const allowed = (facts.allowedCommands ?? []).map(sanitizeNoteToken).filter(Boolean).slice(0, 6);
  if (allowed.length > 0) {
    lines.push(`User permission allow rules: ${allowed.map((c) => `\`${c}\``).join(", ")}.`);
  }

  return lines.join("\n").slice(0, APPROVAL_REVIEWER_MAX_ENV_NOTES_LENGTH);
}
