// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Editor inline FIM cross-file `<|file_sep|>` symbol & recent-edit packer (row 3413,
 * specs/inline-tab-completion.md). Composes `@orvlet/shared/fim-context-packer` (`packContext`,
 * `RecentEdits`) for the live Local Host editor FIM request path with workspace-identity isolation.
 */
import {
  COMPLETION_PACKED_DEFAULT_TOKENS,
  COMPLETION_PACKED_MAX_TOKENS,
  COMPLETION_PACKED_MIN_TOKENS,
  neutralizeFimText,
  type EditorCompletionRequest,
} from "@orvlet/shared";
import { packContext, RecentEdits, type LocalizedFile } from "@orvlet/shared/fim-context-packer";
import { neutralizeControls } from "@orvlet/shared/fim-dialect-matrix";
import type { AdmittedContext } from "./fimRepoContext.js";

const EDITOR_FIM_CONTROLS = Object.freeze([
  "\0",
  "<|file_sep|>",
  "<|repo_name|>",
  "<|fim_prefix|>",
  "<|fim_suffix|>",
  "<|fim_middle|>",
  "<|endoftext|>",
  "<|im_start|>",
  "<|im_end|>",
  "<fim_prefix>",
  "<fim_suffix>",
  "<fim_middle>",
  "<think>",
  "</think>",
  "<tool_call>",
  "</tool_call>",
]);

const MAX_SIGNATURES_PER_FILE = 32;
const MAX_WORKSPACE_RINGS = 64;

const SIGNATURE_LINE_RE =
  /^(?:export\s+(?:default\s+)?(?:async\s+)?)?(?:(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var|def|fn|struct|trait|impl|func|protocol|actor)\s+[A-Za-z_$][\w$]*[^\n{;]*)/u;

/** Extracts bounded top-level symbol signature lines for `packContext` localization. */
export function extractTopLevelSignatures(source: string): string[] {
  const signatures: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of source.split("\n")) {
    if (signatures.length >= MAX_SIGNATURES_PER_FILE) break;
    if (/^\s/u.test(rawLine)) continue;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.length > 220) continue;
    if (!SIGNATURE_LINE_RE.test(trimmed)) continue;
    const sig = trimmed.replace(/\s*\{\s*$/u, "").trim();
    if (sig && !seen.has(sig)) {
      seen.add(sig);
      signatures.push(sig);
    }
  }
  return signatures;
}

/** True when an inline FIM request activates the 1.2K–3.4K `fim-context-packer` path. */
export function shouldUseFimContextPacker(
  request: Pick<EditorCompletionRequest, "contextTokenBudget" | "recentEdits">,
): boolean {
  return request.contextTokenBudget !== undefined || (request.recentEdits !== undefined && request.recentEdits.length > 0);
}

/** Per-workspace `RecentEdits` owner keyed strictly by `workspaceIdentity?.trim() || workspacePath`. */
export function createWorkspaceEditRings(maxWorkspaces = MAX_WORKSPACE_RINGS) {
  const rings = new Map<string, RecentEdits>();
  return {
    forWorkspace(workspace: Pick<EditorCompletionRequest, "workspaceIdentity" | "workspacePath">): RecentEdits {
      const key = workspace.workspaceIdentity?.trim() || workspace.workspacePath;
      const existing = rings.get(key);
      if (existing) {
        rings.delete(key);
        rings.set(key, existing);
        return existing;
      }
      while (rings.size >= maxWorkspaces) {
        const oldest = rings.keys().next().value;
        if (oldest === undefined) break;
        rings.delete(oldest);
      }
      const created = new RecentEdits();
      rings.set(key, created);
      return created;
    },
  };
}

function estimateTokens(text: string): number {
  return text.length === 0 ? 0 : Math.ceil(text.length / 4);
}

/**
 * Packs admitted workspace sibling files and recent edit hunks through `@orvlet/shared/fim-context-packer`
 * (`packContext`) inside the 1,200–3,400 token window, then emits the Qwen FIM prompt with neutralized
 * prefix/suffix delimiters.
 */
export function packEditorFimPrompt(input: {
  readonly activeFile: string;
  readonly prefix: string;
  readonly suffix: string;
  readonly context?: AdmittedContext;
  readonly recentEdits?: readonly string[];
  readonly editRing: RecentEdits;
  readonly tokenBudget?: number;
  readonly countTokens?: (text: string) => number;
}): string {
  const safeActiveFile =
    input.activeFile.length > 0 && !/[\r\n/\\]/u.test(input.activeFile) && neutralizeFimText(input.activeFile) === input.activeFile
      ? input.activeFile
      : null;

  for (const hunk of input.recentEdits ?? []) {
    const cleanedHunk = neutralizeControls(hunk, EDITOR_FIM_CONTROLS);
    if (cleanedHunk.trim()) input.editRing.record(cleanedHunk);
  }
  const edits = input.editRing.snapshot();

  const localizedFiles: LocalizedFile[] = [];
  const seenPaths = new Set<string>();
  for (const file of input.context?.files ?? []) {
    const label = file.relativePath && !/[\r\n\0]/u.test(file.relativePath) ? file.relativePath : file.name;
    if (!label || seenPaths.has(label) || /[\r\n\0]/u.test(label)) continue;
    if (!neutralizeControls(file.text, EDITOR_FIM_CONTROLS).trim()) continue;
    if (Buffer.byteLength(file.text, "utf8") > 2 * 1024 * 1024) continue;
    seenPaths.add(label);
    localizedFiles.push({
      path: label,
      source: file.text,
      signatures: extractTopLevelSignatures(file.text),
    });
  }

  const rawBudget = input.tokenBudget ?? COMPLETION_PACKED_DEFAULT_TOKENS;
  const budget = Math.min(COMPLETION_PACKED_MAX_TOKENS, Math.max(COMPLETION_PACKED_MIN_TOKENS, Math.trunc(rawBudget)));
  const count = input.countTokens ?? estimateTokens;
  const query = `${input.prefix.slice(-512)}\n${input.suffix.slice(0, 256)}`;

  let packedHeader = "";
  if (safeActiveFile && (localizedFiles.length > 0 || edits.length > 0)) {
    try {
      const packed = packContext("", localizedFiles, query, edits, budget, count, EDITOR_FIM_CONTROLS);
      if (packed) {
        packedHeader = `<|repo_name|>workspace\n${packed}<|file_sep|>${safeActiveFile}\n`;
      }
    } catch {
      // Fail safely to bare single-file FIM prompt if admitted excerpts cannot fit the budget.
      packedHeader = "";
    }
  }

  const cleanPrefix = neutralizeFimText(input.prefix);
  const cleanSuffix = neutralizeFimText(input.suffix);
  return `${packedHeader}<|fim_prefix|>${cleanPrefix}<|fim_suffix|>${cleanSuffix}<|fim_middle|>`;
}
