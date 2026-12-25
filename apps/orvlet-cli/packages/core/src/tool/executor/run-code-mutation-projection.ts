import type { DiffHunk } from "@orvlet/contracts";
import { resolveWorkspacePath } from "../path-policy.js";
import type { NestedToolCallResult } from "../types.js";
import type { RunCodeFileMutation } from "./run-code-auto-rollback-row-1165.js";

interface MutationAwareNestedToolCall extends NestedToolCallResult {
  sequence?: number;
  fileMutations?: RunCodeFileMutation[];
}

interface GroupedMutation extends RunCodeFileMutation {
  absolutePath: string;
  chainValid: boolean;
}

export function groupMutations(
  calls: readonly NestedToolCallResult[],
  workingDirectory: string,
  workspaceRoot: string,
): { grouped: GroupedMutation[]; invalidPathCount: number } {
  const ordered = calls
    .map((call, index) => ({ call: call as MutationAwareNestedToolCall, index }))
    .sort((left, right) => (left.call.sequence ?? left.index) - (right.call.sequence ?? right.index));
  const byPath = new Map<string, GroupedMutation>();
  let invalidPathCount = 0;

  for (const { call } of ordered) {
    for (const mutation of call.ok ? call.fileMutations ?? [] : []) {
      let absolutePath: string;
      try {
        absolutePath = resolveWorkspacePath({
          inputPath: mutation.filePath,
          operation: "write",
          workingDirectory,
          workspaceRoot,
        });
      } catch {
        invalidPathCount += 1;
        continue;
      }
      const current = byPath.get(absolutePath);
      if (!current) {
        byPath.set(absolutePath, { ...mutation, absolutePath, chainValid: true });
        continue;
      }
      if (current.content !== mutation.originalFile) current.chainValid = false;
      current.content = mutation.content;
      current.structuredPatch = [...current.structuredPatch, ...mutation.structuredPatch];
    }
  }

  return { grouped: [...byPath.values()], invalidPathCount };
}

export function toCheckpointMutation(mutation: GroupedMutation): RunCodeFileMutation {
  return {
    filePath: mutation.filePath,
    originalFile: mutation.originalFile,
    content: mutation.content,
    structuredPatch: mutation.structuredPatch,
  };
}

export function parseMutation(value: unknown): RunCodeFileMutation | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.filePath !== "string" || value.filePath.trim().length === 0) return undefined;
  const originalFile = value.originalFile;
  if (originalFile !== null && typeof originalFile !== "string") return undefined;
  const content = value.content;
  if ((typeof content !== "string" && content !== null) || !Array.isArray(value.structuredPatch)) return undefined;
  const structuredPatch = value.structuredPatch.filter(isDiffHunk);
  if (structuredPatch.length !== value.structuredPatch.length) return undefined;
  return {
    filePath: value.filePath,
    originalFile,
    content,
    structuredPatch,
  };
}

function isDiffHunk(value: unknown): value is DiffHunk {
  return (
    isRecord(value) &&
    Number.isInteger(value.oldStart) &&
    Number.isInteger(value.oldLines) &&
    Number.isInteger(value.newStart) &&
    Number.isInteger(value.newLines) &&
    Array.isArray(value.lines) &&
    value.lines.every((line) => typeof line === "string")
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
