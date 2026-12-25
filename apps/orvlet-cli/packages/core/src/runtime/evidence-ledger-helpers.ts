// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure helpers for EvidenceConditionLedger (specs/evidence-conditioned-execution.md).
import { access } from "node:fs/promises";
import type { ToolExecutionResult } from "../tool/types.js";
import {
  GREEN_PATCH_CHECKPOINT_MAX_BYTES,
  type WorkspaceDiffCapturer,
} from "./evidence-green-checkpoint.js";

export const ECLOOP_ENV_VAR = "ORVLET_ECLOOP";

export interface EvidenceConditionedExecutionOptions {
  enabled: boolean;
  maxCheckpointBytes?: number;
  now?: () => number;
  captureDiff?: WorkspaceDiffCapturer;
  fileExists?: (absolutePath: string) => Promise<boolean>;
}

export type EvidenceConditionedExecutionConfig = boolean | EvidenceConditionedExecutionOptions;

export interface ResolvedEvidenceConditionedExecutionConfig {
  enabled: boolean;
  maxCheckpointBytes: number;
  now?: () => number;
  captureDiff?: WorkspaceDiffCapturer;
  fileExists?: (absolutePath: string) => Promise<boolean>;
}

export function resolveEvidenceConditionedExecutionConfig(
  config?: EvidenceConditionedExecutionConfig,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedEvidenceConditionedExecutionConfig {
  if (config === false) {
    return { enabled: false, maxCheckpointBytes: GREEN_PATCH_CHECKPOINT_MAX_BYTES };
  }
  if (config === true) {
    return { enabled: true, maxCheckpointBytes: GREEN_PATCH_CHECKPOINT_MAX_BYTES };
  }
  if (typeof config === "object" && config !== null) {
    return {
      enabled: config.enabled === true,
      maxCheckpointBytes:
        typeof config.maxCheckpointBytes === "number" &&
        Number.isFinite(config.maxCheckpointBytes) &&
        config.maxCheckpointBytes >= 0
          ? Math.floor(config.maxCheckpointBytes)
          : GREEN_PATCH_CHECKPOINT_MAX_BYTES,
      ...(config.now ? { now: config.now } : {}),
      ...(config.captureDiff ? { captureDiff: config.captureDiff } : {}),
      ...(config.fileExists ? { fileExists: config.fileExists } : {}),
    };
  }
  return {
    enabled: env[ECLOOP_ENV_VAR]?.trim() === "1",
    maxCheckpointBytes: GREEN_PATCH_CHECKPOINT_MAX_BYTES,
  };
}

export const MUTATING_FILE_TOOLS = new Set(["Edit", "Write", "ApplyPatch", "Patch", "HashlineEdit", "ast_edit"]);
export const SYMBOL_SEARCH_TOOLS = new Set([
  "Grep",
  "Glob",
  "ast_grep",
  "lsp_definition",
  "lsp_references",
  "lsp_symbols",
  "lsp_hover",
  "lsp_diagnostics",
]);
export const COMPLETION_CLAIM_REGEX =
  /\b(?:all\s+tests?\s+pass(?:ed|ing)?|tests?\s+(?:are\s+)?green|verified\s+with\s+tests?|ready\s+to\s+commit|committed\s+the\s+changes)\b/iu;

const SYMBOL_DECL_REGEX =
  /\b(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var|def|fn|func|struct)\s+([A-Za-z_][A-Za-z0-9_]*)/gu;
const MAX_EXTRACTED_SYMBOLS_PER_READ = 64;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readStringField(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

/** Extracts `*** Update File:` and `*** Delete File:` paths from ApplyPatch text (skips `*** Add File:`). */
export function extractExistingPatchTargets(patchText: string): string[] {
  const targets: string[] = [];
  for (const line of patchText.split(/\r?\n/u)) {
    const match = /^\*\*\*\s+(?:Update|Delete)\s+File:\s*(.+?)\s*$/u.exec(line);
    if (match?.[1]) targets.push(match[1].trim());
  }
  return targets;
}

/** Extracts all modified/added/deleted paths from ApplyPatch text for mutation tracking. */
export function extractAllPatchTargets(patchText: string): string[] {
  const targets: string[] = [];
  for (const line of patchText.split(/\r?\n/u)) {
    const match = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+?)\s*$/u.exec(line);
    if (match?.[1]) targets.push(match[1].trim());
    const move = /^\*\*\*\s+Move\s+to:\s*(.+?)\s*$/u.exec(line);
    if (move?.[1]) targets.push(move[1].trim());
  }
  return targets;
}

export function extractMutatingTargetPaths(
  toolName: string,
  input: unknown,
  existingOnly: boolean,
): string[] {
  if (!isRecord(input)) return [];
  if (toolName === "ApplyPatch" || toolName === "Patch") {
    const patchText = readStringField(input, ["patch_text", "patch", "patchText", "input"]);
    if (!patchText) return [];
    return existingOnly ? extractExistingPatchTargets(patchText) : extractAllPatchTargets(patchText);
  }
  const single = readStringField(input, ["file_path", "path", "filePath"]);
  return single ? [single] : [];
}

export function extractBashExitCode(result: ToolExecutionResult): number | undefined {
  if (isRecord(result.output) && typeof result.output.exitCode === "number" && Number.isFinite(result.output.exitCode)) {
    return Math.trunc(result.output.exitCode);
  }
  return undefined;
}

export function extractSymbolsFromText(text: string): string[] {
  const symbols: string[] = [];
  const seen = new Set<string>();
  SYMBOL_DECL_REGEX.lastIndex = 0;
  for (const match of text.matchAll(SYMBOL_DECL_REGEX)) {
    const name = match[1];
    if (!name || seen.has(name)) continue;
    seen.add(name);
    symbols.push(name);
    if (symbols.length >= MAX_EXTRACTED_SYMBOLS_PER_READ) break;
  }
  return symbols;
}

export async function defaultFileExists(absolutePath: string): Promise<boolean> {
  try {
    await access(absolutePath);
    return true;
  } catch {
    return false;
  }
}
