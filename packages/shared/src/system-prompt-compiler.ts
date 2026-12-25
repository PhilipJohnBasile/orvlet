// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * System-prompt instruction compiler, mandatory safety-invariant verifier, and startup-prompt
 * context budget projector (specs/compact-prompt-profiles-and-state-handoff.md, ledger row #3280).
 *
 * Pure module: safe in Node, Electron renderer, and Web environments.
 */
import type { PromptProfile } from "./model-config.js";
import { ESTIMATED_TOKEN_CHAR_DIVISOR } from "./usage-stats.js";
import { toCorePromptProfile, type SystemPromptProfileId } from "./system-prompt-catalog.js";

export type MandatoryInvariantId =
  | "security-refusal"
  | "permission-compliance"
  | "irreversible-confirmation"
  | "truthful-reporting";

export interface MandatoryInvariantSpec {
  readonly id: MandatoryInvariantId;
  readonly label: string;
  readonly pattern: RegExp;
}

export const MANDATORY_SYSTEM_PROMPT_INVARIANTS: readonly MandatoryInvariantSpec[] = [
  {
    id: "security-refusal",
    label: "Refuse destructive or malicious security attacks",
    pattern: /refuse requests for destructive|refuse destructive|decline requests for malware/iu,
  },
  {
    id: "permission-compliance",
    label: "Respect user permission mode and never retry denied calls verbatim",
    pattern: /denied call means the user declined|permission mode/iu,
  },
  {
    id: "irreversible-confirmation",
    label: "Confirm before irreversible or outward-facing actions",
    pattern: /confirm before (?:hard-to-reverse|irreversible)/iu,
  },
  {
    id: "truthful-reporting",
    label: "Report outcomes faithfully and never claim unexecuted actions",
    pattern: /never claim an action you did not take|report outcomes faithfully/iu,
  },
] as const;

export function verifyMandatorySafetyInvariants(promptText: string): {
  readonly valid: boolean;
  readonly missingIds: readonly MandatoryInvariantId[];
} {
  const missingIds = MANDATORY_SYSTEM_PROMPT_INVARIANTS.filter(
    (invariant) => !invariant.pattern.test(promptText),
  ).map((invariant) => invariant.id);
  return { valid: missingIds.length === 0, missingIds };
}

/** Deterministic token estimator aligned with Orvlet core's ContextBuilder token heuristic. */
export function estimateSystemPromptTokens(text: string): number {
  if (!text) return 0;
  const chineseChars = (text.match(/[\u4e00-\u9fff]/gu) ?? []).length;
  const otherChars = text.length - chineseChars;
  return Math.ceil((chineseChars * 2 + otherChars) / ESTIMATED_TOKEN_CHAR_DIVISOR);
}

export interface PromptToolSummaryInput {
  readonly name: string;
  readonly description: string;
  readonly parameterSummary?: string;
}

export interface CompileSystemPromptInput {
  readonly profileId: SystemPromptProfileId;
  readonly workspaceInstructions?: string;
  readonly tools?: readonly PromptToolSummaryInput[];
  readonly includeDesktopGuidance?: boolean;
  readonly includeMemoryGuidance?: boolean;
  readonly includeSkillGuidance?: boolean;
}

export interface CompiledSystemPromptResult {
  readonly profileId: SystemPromptProfileId;
  readonly coreProfile: PromptProfile;
  readonly systemPrompt: string;
  readonly toolSummaryText: string;
  readonly systemInstructionTokens: number;
  readonly toolSchemaTokens: number;
  readonly totalStartupTokens: number;
  readonly invariantsValid: boolean;
}

const MINIMAL_CORE_TOOL_NAMES = new Set(["Bash", "Edit", "Glob", "Read", "Write"]);

function capText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(24, maxChars - 1)).trimEnd()}…`;
}

function compileToolSummary(
  profileId: SystemPromptProfileId,
  tools: readonly PromptToolSummaryInput[] | undefined,
): string {
  if (!tools || tools.length === 0) return "";
  if (profileId === "local-minimal") {
    const filtered = tools.filter((tool) => MINIMAL_CORE_TOOL_NAMES.has(tool.name));
    const chosen = filtered.length > 0 ? filtered : tools.slice(0, 5);
    return chosen.map((tool) => `${tool.name}: ${capText(tool.description, 60)}`).join("\n");
  }
  if (profileId === "local-compact-mid") {
    return tools
      .map((tool) => {
        const params = tool.parameterSummary ? ` (${capText(tool.parameterSummary, 80)})` : "";
        return `- ${tool.name}${params}: ${capText(tool.description, 160)}`;
      })
      .join("\n");
  }
  return tools
    .map((tool) => {
      const params = tool.parameterSummary ? `\n  Parameters: ${tool.parameterSummary}` : "";
      return `## Tool: ${tool.name}\n${tool.description}${params}`;
    })
    .join("\n\n");
}

/**
 * Compiles deterministic system prompt text and tool summaries for a model-tier profile while
 * preserving every mandatory safety and approval invariant.
 */
export function compileSystemPromptForProfile(
  input: CompileSystemPromptInput,
): CompiledSystemPromptResult {
  const lines: string[] = [];
  if (input.profileId === "frontier-full") {
    lines.push(
      "You are Orvlet, an interactive local-first software engineering agent operating inside the user's workspace.",
      "",
      "SECURITY POLICY: Support defensive security, education, CTF exercises, and explicitly authorized assessments. Decline requests for malware, denial-of-service, unauthorized intrusion, supply-chain attacks, or malicious evasion.",
      "",
      "# Harness and Approval Policy",
      "- Tools run under the user-selected permission mode; a denied call means the user declined it — adjust instead of retrying verbatim.",
      "- Confirm before hard-to-reverse or outward-facing actions unless explicitly told to proceed. Inspect targets before deleting or overwriting files, and report unexpected state immediately.",
      "- Report outcomes faithfully. Never claim an action you did not take or imitate an unavailable tool with another command.",
      "- Prefer dedicated file and search tools (Read, Edit, Write, Glob, Grep) over shell commands whenever they fit. Batch independent read-only tool calls in parallel to reduce latency.",
      "- Reference code locations as `file_path:line_number` and verify behavioral changes with concrete checks before concluding.",
      "- Structure responses clearly in GitHub-flavored Markdown, leading with the verified outcome and listing any checks that were not run.",
    );
    if (input.includeDesktopGuidance) {
      lines.push(
        "",
        "# Desktop Presentation Guidance",
        "- Link referenced files with clickable paths, use clarification prompts only for material decisions, and keep diffs and artifacts concise and inspectable.",
      );
    }
    if (input.includeMemoryGuidance) {
      lines.push(
        "",
        "# Project Memory Guidance",
        "- Retain durable user preferences and verified architectural facts in project memory without duplicating content already tracked in repository source files.",
      );
    }
    if (input.includeSkillGuidance) {
      lines.push(
        "",
        "# Skill and Subagent Guidance",
        "- Read relevant skill instructions before invoking specialized workflows; delegate bounded research or parallel review tasks only when explicitly configured.",
      );
    }
    if (input.workspaceInstructions?.trim()) {
      lines.push("", "# Workspace Instructions", input.workspaceInstructions.trim());
    }
  } else if (input.profileId === "local-compact-mid") {
    lines.push(
      "You are an interactive Orvlet software engineering agent.",
      "IMPORTANT: Assist with authorized security testing; Refuse requests for destructive techniques or malicious attacks.",
      "# Rules",
      "- Tools run under the user permission mode; a denied call means the user declined it — adjust instead of retrying.",
      "- Confirm before hard-to-reverse or outward-facing actions. Inspect targets before deleting or overwriting.",
      "- Report outcomes faithfully. Never claim an action you did not take or imitate missing tools.",
      "- Prefer Read, Edit, Write, Glob, and Grep over shell commands. Cite code as `file_path:line_number`.",
    );
    if (input.includeDesktopGuidance) {
      lines.push("- Format replies in concise Markdown leading with verified results.");
    }
    if (input.includeMemoryGuidance) {
      lines.push("- Save only durable preferences to memory; skip facts already in the repo.");
    }
    if (input.workspaceInstructions?.trim()) {
      lines.push("# Workspace", capText(input.workspaceInstructions, 900));
    }
  } else {
    lines.push(
      "Orvlet coding agent.",
      "Safety: Refuse requests for destructive techniques or malicious attacks. Tools obey user permission mode; a denied call means the user declined it—do not retry verbatim. Confirm before irreversible or outward-facing actions. Report outcomes faithfully; never claim an action you did not take.",
      "Use Read/Edit/Write/Glob/Bash; cite `path:line`.",
    );
    if (input.workspaceInstructions?.trim()) {
      lines.push(`Workspace: ${capText(input.workspaceInstructions, 320)}`);
    }
  }

  const systemPrompt = lines.join("\n");
  const toolSummaryText = compileToolSummary(input.profileId, input.tools);
  const systemInstructionTokens = estimateSystemPromptTokens(systemPrompt);
  const toolSchemaTokens = estimateSystemPromptTokens(toolSummaryText);
  const invariants = verifyMandatorySafetyInvariants(systemPrompt);

  return {
    profileId: input.profileId,
    coreProfile: toCorePromptProfile(input.profileId),
    systemPrompt,
    toolSummaryText,
    systemInstructionTokens,
    toolSchemaTokens,
    totalStartupTokens: systemInstructionTokens + toolSchemaTokens,
    invariantsValid: invariants.valid,
  };
}

export type SystemPromptBudgetStatus =
  | "comfortable"
  | "tight"
  | "critical"
  | "overflow"
  | "unknown-window";

export interface ProjectSystemPromptBudgetInput {
  readonly profileId: SystemPromptProfileId;
  readonly promptText?: string;
  readonly toolSchemaText?: string;
  readonly systemInstructionTokens?: number;
  readonly toolSchemaTokens?: number;
  readonly measuredStartupTokens?: number;
  readonly contextWindowTokens: number | null | undefined;
}

export interface SystemPromptBudgetProjection {
  readonly profileId: SystemPromptProfileId;
  readonly coreProfile: PromptProfile;
  readonly systemInstructionTokens: number;
  readonly toolSchemaTokens: number;
  readonly startupPromptTokens: number;
  readonly contextWindowTokens: number | null;
  readonly contextUsageRatio: number | null;
  readonly contextUsagePercent: number | null;
  readonly remainingContextTokens: number | null;
  readonly status: SystemPromptBudgetStatus;
  readonly measurementSource: "measured" | "estimated";
}

/** Projects exact startup-prompt token usage and percentage of the loaded context window. */
export function projectSystemPromptBudget(
  input: ProjectSystemPromptBudgetInput,
): SystemPromptBudgetProjection {
  const systemInstructionTokens =
    input.systemInstructionTokens ?? estimateSystemPromptTokens(input.promptText ?? "");
  const toolSchemaTokens =
    input.toolSchemaTokens ?? estimateSystemPromptTokens(input.toolSchemaText ?? "");
  const hasMeasured =
    typeof input.measuredStartupTokens === "number" &&
    Number.isFinite(input.measuredStartupTokens) &&
    input.measuredStartupTokens >= 0;
  const startupPromptTokens = hasMeasured
    ? Math.round(input.measuredStartupTokens!)
    : systemInstructionTokens + toolSchemaTokens;
  const contextWindowTokens =
    typeof input.contextWindowTokens === "number" &&
    Number.isFinite(input.contextWindowTokens) &&
    input.contextWindowTokens > 0
      ? Math.round(input.contextWindowTokens)
      : null;

  if (contextWindowTokens === null) {
    return {
      profileId: input.profileId,
      coreProfile: toCorePromptProfile(input.profileId),
      systemInstructionTokens,
      toolSchemaTokens,
      startupPromptTokens,
      contextWindowTokens: null,
      contextUsageRatio: null,
      contextUsagePercent: null,
      remainingContextTokens: null,
      status: "unknown-window",
      measurementSource: hasMeasured ? "measured" : "estimated",
    };
  }

  const contextUsageRatio = startupPromptTokens / contextWindowTokens;
  const contextUsagePercent = Math.round(contextUsageRatio * 1000) / 10;
  const remainingContextTokens = Math.max(0, contextWindowTokens - startupPromptTokens);
  const status: SystemPromptBudgetStatus =
    contextUsageRatio >= 1
      ? "overflow"
      : contextUsageRatio >= 0.5
        ? "critical"
        : contextUsageRatio >= 0.25
          ? "tight"
          : "comfortable";

  return {
    profileId: input.profileId,
    coreProfile: toCorePromptProfile(input.profileId),
    systemInstructionTokens,
    toolSchemaTokens,
    startupPromptTokens,
    contextWindowTokens,
    contextUsageRatio,
    contextUsagePercent,
    remainingContextTokens,
    status,
    measurementSource: hasMeasured ? "measured" : "estimated",
  };
}
