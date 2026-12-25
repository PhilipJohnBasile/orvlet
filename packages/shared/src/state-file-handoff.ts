// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Explicit Markdown state-file fresh-session handoff codec and policy helpers
 * (specs/compact-prompt-profiles-and-state-handoff.md, ledger row #3280).
 *
 * Pure module: safe in Node, Electron renderer, and Web environments.
 */
import { z } from "zod";
import { resolveWorkspaceKey } from "./workspace-key.js";

export const STATE_FILE_HANDOFF_VERSION = 1 as const;
export const STATE_FILE_HANDOFF_COMMAND = "/handoff-file" as const;
export const STATE_FILE_HANDOFF_DEFAULT_THRESHOLD_PERCENT = 75;
export const STATE_FILE_HANDOFF_EMPTY_MARKER = "_None_";

export const STATE_FILE_HANDOFF_LIMITS = {
  maxGoalChars: 1_200,
  maxNextStepChars: 1_200,
  maxItemChars: 400,
  maxItemsPerList: 24,
  maxFileBytes: 32_768,
} as const;

export const stateFileHandoffTriggerSchema = z.enum([
  "slash-command",
  "context-threshold",
  "manual",
]);
export type StateFileHandoffTrigger = z.infer<typeof stateFileHandoffTriggerSchema>;

const boundedListItemSchema = z
  .string()
  .trim()
  .min(1)
  .max(STATE_FILE_HANDOFF_LIMITS.maxItemChars);

export const stateFileHandoffBriefSchema = z
  .object({
    version: z.literal(STATE_FILE_HANDOFF_VERSION).default(STATE_FILE_HANDOFF_VERSION),
    sourceTaskId: z.string().trim().min(1).max(200),
    workspaceKey: z.string().trim().min(1).max(4096),
    createdAt: z.string().trim().min(1).max(64),
    trigger: stateFileHandoffTriggerSchema.default("slash-command"),
    contextUsagePercent: z.number().min(0).max(1000).optional(),
    goal: z.string().trim().min(1).max(STATE_FILE_HANDOFF_LIMITS.maxGoalChars),
    verifiedTestResults: z
      .array(boundedListItemSchema)
      .max(STATE_FILE_HANDOFF_LIMITS.maxItemsPerList),
    editedFiles: z.array(boundedListItemSchema).max(STATE_FILE_HANDOFF_LIMITS.maxItemsPerList),
    blockers: z.array(boundedListItemSchema).max(STATE_FILE_HANDOFF_LIMITS.maxItemsPerList),
    nextStep: z.string().trim().min(1).max(STATE_FILE_HANDOFF_LIMITS.maxNextStepChars),
  })
  .strict();

export type StateFileHandoffBrief = z.infer<typeof stateFileHandoffBriefSchema>;

export interface StateFileHandoffDraftInput {
  readonly sourceTaskId: string;
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly createdAt?: string;
  readonly trigger?: StateFileHandoffTrigger;
  readonly contextUsagePercent?: number;
  readonly goal: string;
  readonly verifiedTestResults?: readonly string[];
  readonly editedFiles?: readonly string[];
  readonly blockers?: readonly string[];
  readonly nextStep: string;
}

export class StateFileHandoffParseError extends Error {
  readonly code: "size-limit" | "missing-metadata" | "missing-section" | "invalid-schema";
  readonly field?: string;

  constructor(
    code: "size-limit" | "missing-metadata" | "missing-section" | "invalid-schema",
    message: string,
    field?: string,
  ) {
    super(message);
    this.name = "StateFileHandoffParseError";
    this.code = code;
    this.field = field;
  }
}

function truncateToBound(text: string, maxChars: number): string {
  const normalized = text.replace(/\r\n/gu, "\n").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function normalizeListItems(items: readonly string[] | undefined): string[] {
  if (!items) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of items) {
    const cleaned = truncateToBound(raw.replace(/\s*\n+\s*/gu, " "), STATE_FILE_HANDOFF_LIMITS.maxItemChars);
    if (!cleaned || cleaned === STATE_FILE_HANDOFF_EMPTY_MARKER || seen.has(cleaned)) continue;
    seen.add(cleaned);
    normalized.push(cleaned);
    if (normalized.length >= STATE_FILE_HANDOFF_LIMITS.maxItemsPerList) break;
  }
  return normalized;
}

/** Builds a validated, bounded StateFileHandoffBrief keyed by workspaceIdentity || workspacePath. */
export function buildStateFileHandoffBrief(
  input: StateFileHandoffDraftInput,
): StateFileHandoffBrief {
  const workspaceKey = resolveWorkspaceKey({
    workspacePath: input.workspacePath,
    workspaceIdentity: input.workspaceIdentity,
  });
  const candidate = {
    version: STATE_FILE_HANDOFF_VERSION,
    sourceTaskId: input.sourceTaskId.trim(),
    workspaceKey,
    createdAt: (input.createdAt ?? new Date().toISOString()).trim(),
    trigger: input.trigger ?? "slash-command",
    ...(input.contextUsagePercent !== undefined
      ? { contextUsagePercent: Math.round(input.contextUsagePercent * 10) / 10 }
      : {}),
    goal: truncateToBound(input.goal, STATE_FILE_HANDOFF_LIMITS.maxGoalChars),
    verifiedTestResults: normalizeListItems(input.verifiedTestResults),
    editedFiles: normalizeListItems(input.editedFiles),
    blockers: normalizeListItems(input.blockers),
    nextStep: truncateToBound(input.nextStep, STATE_FILE_HANDOFF_LIMITS.maxNextStepChars),
  };
  return stateFileHandoffBriefSchema.parse(candidate);
}

function formatListSection(items: readonly string[]): string {
  if (items.length === 0) return STATE_FILE_HANDOFF_EMPTY_MARKER;
  return items.map((item) => `- ${item.replace(/\r?\n/gu, " ").trim()}`).join("\n");
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/gu, " ").trim();
}

/** Serializes a StateFileHandoffBrief into a clean, human-editable Markdown file. */
export function serializeStateFileHandoffMarkdown(brief: StateFileHandoffBrief): string {
  const validated = stateFileHandoffBriefSchema.parse(brief);
  const frontmatterLines = [
    "---",
    `version: ${validated.version}`,
    `sourceTaskId: ${sanitizeHeaderValue(validated.sourceTaskId)}`,
    `workspaceKey: ${sanitizeHeaderValue(validated.workspaceKey)}`,
    `createdAt: ${sanitizeHeaderValue(validated.createdAt)}`,
    `trigger: ${validated.trigger}`,
  ];
  if (validated.contextUsagePercent !== undefined) {
    frontmatterLines.push(`contextUsagePercent: ${validated.contextUsagePercent}`);
  }
  frontmatterLines.push("---");

  return [
    ...frontmatterLines,
    "",
    "# Session Handoff Brief",
    "",
    "## Goal",
    validated.goal,
    "",
    "## Verified Test Results",
    formatListSection(validated.verifiedTestResults),
    "",
    "## Edited Files",
    formatListSection(validated.editedFiles),
    "",
    "## Blockers",
    formatListSection(validated.blockers),
    "",
    "## Next Step",
    validated.nextStep,
    "",
  ].join("\n");
}

const SECTION_HEADING_MAP: Readonly<Record<string, string>> = {
  goal: "goal",
  "verified test results": "verifiedTestResults",
  "edited files": "editedFiles",
  blockers: "blockers",
  "next step": "nextStep",
};

function parseBulletSection(rawBody: string): string[] {
  const trimmed = rawBody.trim();
  if (!trimmed || trimmed === STATE_FILE_HANDOFF_EMPTY_MARKER || /^none$/iu.test(trimmed)) {
    return [];
  }
  const items: string[] = [];
  for (const line of trimmed.split("\n")) {
    const cleaned = line.trim();
    if (!cleaned) continue;
    const withoutBullet = cleaned.replace(/^[-*+]\s+/u, "").trim();
    if (!withoutBullet || withoutBullet === STATE_FILE_HANDOFF_EMPTY_MARKER) continue;
    items.push(withoutBullet);
  }
  return items;
}

/** Parses an editable Markdown handoff brief back into a validated StateFileHandoffBrief. */
export function parseStateFileHandoffMarkdown(markdown: string): StateFileHandoffBrief {
  const byteLength = new TextEncoder().encode(markdown).byteLength;
  if (byteLength > STATE_FILE_HANDOFF_LIMITS.maxFileBytes) {
    throw new StateFileHandoffParseError(
      "size-limit",
      `Handoff brief exceeds the ${STATE_FILE_HANDOFF_LIMITS.maxFileBytes}-byte limit.`,
    );
  }
  const normalized = markdown.replace(/^\uFEFF/u, "").replace(/\r\n/gu, "\n");
  const fmMatch = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/u.exec(normalized);
  if (!fmMatch) {
    throw new StateFileHandoffParseError(
      "missing-metadata",
      "Handoff Markdown file is missing its leading --- metadata block.",
      "frontmatter",
    );
  }

  const meta: Record<string, string> = {};
  for (const rawLine of fmMatch[1]!.split("\n")) {
    const idx = rawLine.indexOf(":");
    if (idx <= 0) continue;
    const key = rawLine.slice(0, idx).trim();
    const value = rawLine.slice(idx + 1).trim();
    if (key) meta[key] = value;
  }

  const body = fmMatch[2]!;
  const sections = new Map<string, string[]>();
  let activeKey: string | null = null;
  for (const line of body.split("\n")) {
    const headingMatch = /^##\s+(.+?)\s*$/u.exec(line);
    if (headingMatch) {
      const canonical = SECTION_HEADING_MAP[headingMatch[1]!.trim().toLowerCase()];
      activeKey = canonical ?? null;
      if (activeKey && !sections.has(activeKey)) sections.set(activeKey, []);
      continue;
    }
    if (activeKey) sections.get(activeKey)!.push(line);
  }

  for (const requiredKey of ["goal", "verifiedTestResults", "editedFiles", "blockers", "nextStep"]) {
    if (!sections.has(requiredKey)) {
      throw new StateFileHandoffParseError(
        "missing-section",
        `Handoff Markdown file is missing required section "${requiredKey}".`,
        requiredKey,
      );
    }
  }

  const versionNumber = Number(meta.version ?? STATE_FILE_HANDOFF_VERSION);
  const contextUsageRaw = meta.contextUsagePercent;
  const contextUsagePercent =
    contextUsageRaw !== undefined && contextUsageRaw !== "" ? Number(contextUsageRaw) : undefined;

  const parsed = stateFileHandoffBriefSchema.safeParse({
    version: versionNumber,
    sourceTaskId: meta.sourceTaskId ?? "",
    workspaceKey: meta.workspaceKey ?? "",
    createdAt: meta.createdAt ?? "",
    trigger: meta.trigger ?? "slash-command",
    ...(contextUsagePercent !== undefined ? { contextUsagePercent } : {}),
    goal: sections.get("goal")!.join("\n").trim(),
    verifiedTestResults: parseBulletSection(sections.get("verifiedTestResults")!.join("\n")),
    editedFiles: parseBulletSection(sections.get("editedFiles")!.join("\n")),
    blockers: parseBulletSection(sections.get("blockers")!.join("\n")),
    nextStep: sections.get("nextStep")!.join("\n").trim(),
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new StateFileHandoffParseError(
      "invalid-schema",
      `Invalid handoff brief (${issue?.path.join(".") || "root"}): ${issue?.message ?? "validation failed"}`,
      issue?.path.join(".") || undefined,
    );
  }
  return parsed.data;
}

export interface StateFileHandoffThresholdEvaluation {
  readonly shouldTrigger: boolean;
  readonly thresholdPercent: number;
  readonly reason: string | null;
}

/** Evaluates whether opt-in context-threshold state-file handoff should trigger. */
export function shouldTriggerStateFileHandoff(input: {
  readonly enabled: boolean;
  readonly contextUsagePercent: number | null;
  readonly thresholdPercent?: number;
}): StateFileHandoffThresholdEvaluation {
  const thresholdPercent =
    typeof input.thresholdPercent === "number" &&
    Number.isFinite(input.thresholdPercent) &&
    input.thresholdPercent >= 10 &&
    input.thresholdPercent <= 98
      ? input.thresholdPercent
      : STATE_FILE_HANDOFF_DEFAULT_THRESHOLD_PERCENT;
  if (!input.enabled || input.contextUsagePercent === null || !Number.isFinite(input.contextUsagePercent)) {
    return { shouldTrigger: false, thresholdPercent, reason: null };
  }
  if (input.contextUsagePercent >= thresholdPercent) {
    return {
      shouldTrigger: true,
      thresholdPercent,
      reason: `Context usage (${input.contextUsagePercent.toFixed(1)}%) reached the ${thresholdPercent}% state-file handoff threshold.`,
    };
  }
  return { shouldTrigger: false, thresholdPercent, reason: null };
}

/** Formats a lossless fresh-context continuation prompt carrying all five verified sections. */
export function buildFreshSessionContinuationPrompt(input: {
  readonly brief: StateFileHandoffBrief;
  readonly handoffFilePath: string;
  readonly userNote?: string;
}): string {
  const { brief, handoffFilePath } = input;
  const lines = [
    `Continue from verified state-file handoff \`${handoffFilePath}\` (source task: \`${brief.sourceTaskId}\`).`,
    "Do not summarize away or re-assume verified facts below; treat them as the starting state for this fresh session.",
    "",
    "## Goal",
    brief.goal,
    "",
    "## Verified Test Results",
    formatListSection(brief.verifiedTestResults),
    "",
    "## Edited Files",
    formatListSection(brief.editedFiles),
    "",
    "## Blockers",
    formatListSection(brief.blockers),
    "",
    "## Next Step",
    brief.nextStep,
  ];
  if (input.userNote?.trim()) {
    lines.push("", "## Additional User Note", input.userNote.trim());
  }
  return lines.join("\n");
}
