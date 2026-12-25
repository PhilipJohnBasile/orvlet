// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Claude Code v2.1.332 MCP `server:skill` resolver, fail-closed `PreSkillShellCommand` hook
// dispatcher, bounded 20s FIFO read-timeout helper, and session save/resume notices (`#3400`).
import { constants as fsConstants } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { z } from "zod";
export {
  parseMcpSkillIdentifier,
  resolveSlashMenuSkills,
  type LocalSkillDescriptor,
  type McpSkillDescriptor,
  type ParsedSkillIdentifier,
  type SlashMenuCollision,
  type SlashMenuResolution,
  type SlashMenuSkillItem,
} from "./mcp-skill-slash-menu.js";

export const DEFAULT_FIFO_READ_TIMEOUT_MS = 20_000;
export const DEFAULT_MAX_FIFO_BYTES = 2 * 1024 * 1024;

export const preSkillShellCommandInputSchema = z
  .object({
    skillId: z.string().trim().min(1).max(160),
    command: z.string().trim().min(1).max(4096),
    args: z.array(z.string().max(4096)).max(128).default([]),
    cwd: z.string().trim().min(1).max(4096),
    environmentKeys: z.array(z.string().max(128)).max(128).optional(),
  })
  .strict();

export type PreSkillShellCommandInput = z.infer<typeof preSkillShellCommandInputSchema>;

export const preSkillShellHookVerdictSchema = z
  .object({
    decision: z.enum(["allow", "deny"]),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export type PreSkillShellHookVerdict = z.infer<typeof preSkillShellHookVerdictSchema>;

export interface PreSkillShellHookRegistration {
  readonly id: string;
  readonly timeoutMs?: number;
  readonly evaluate: (input: PreSkillShellCommandInput, signal: AbortSignal) => Promise<unknown> | unknown;
}

export interface PreSkillHookOutcome {
  readonly hookId: string;
  readonly decision: "allow" | "deny";
  readonly reason: string;
}

export interface PreSkillShellCommandResult {
  readonly allowed: boolean;
  readonly reason: string;
  readonly hookOutcomes: readonly PreSkillHookOutcome[];
}

/**
 * Fail-closed `PreSkillShellCommand` hook dispatcher: every registered hook must return a valid
 * `{ decision: "allow" }` verdict before its timeout; deny, throw, timeout, or malformed responses deny execution.
 */
export async function dispatchPreSkillShellCommandHooks(
  rawInput: PreSkillShellCommandInput,
  hooks: readonly PreSkillShellHookRegistration[],
  defaultTimeoutMs = 2_000,
): Promise<PreSkillShellCommandResult> {
  const parsedInput = preSkillShellCommandInputSchema.safeParse(rawInput);
  if (!parsedInput.success) {
    return {
      allowed: false,
      reason: `Invalid PreSkillShellCommand input: ${parsedInput.error.issues.map((i) => i.message).join("; ")}`,
      hookOutcomes: [],
    };
  }
  const input = parsedInput.data;
  const hookOutcomes: PreSkillHookOutcome[] = [];

  for (const hook of hooks) {
    const timeoutMs = Math.max(1, hook.timeoutMs ?? defaultTimeoutMs);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const verdictRaw = await Promise.race([
        Promise.resolve(hook.evaluate(input, controller.signal)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error(`Hook '${hook.id}' timed out after ${timeoutMs} ms.`));
          }, timeoutMs);
        }),
      ]);
      const verdict = preSkillShellHookVerdictSchema.safeParse(verdictRaw);
      if (!verdict.success) {
        const reason = `Hook '${hook.id}' returned malformed verdict (failing closed).`;
        hookOutcomes.push({ hookId: hook.id, decision: "deny", reason });
        return { allowed: false, reason, hookOutcomes };
      }
      if (verdict.data.decision === "deny") {
        const reason = verdict.data.reason ?? `Denied by PreSkillShellCommand hook '${hook.id}'.`;
        hookOutcomes.push({ hookId: hook.id, decision: "deny", reason });
        return { allowed: false, reason, hookOutcomes };
      }
      hookOutcomes.push({
        hookId: hook.id,
        decision: "allow",
        reason: verdict.data.reason ?? "Allowed by hook policy.",
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : `Hook '${hook.id}' threw an error.`;
      hookOutcomes.push({ hookId: hook.id, decision: "deny", reason });
      return { allowed: false, reason, hookOutcomes };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  return {
    allowed: true,
    reason: hooks.length === 0 ? "No PreSkillShellCommand hooks registered; allowed." : "All PreSkillShellCommand hooks allowed.",
    hookOutcomes,
  };
}

export class FifoReadTimeoutError extends Error {
  readonly code = "FIFO_READ_TIMEOUT" as const;
  readonly timeoutMs: number;
  readonly filePath: string;
  constructor(filePath: string, timeoutMs: number) {
    super(`Timed out reading FIFO/named pipe '${filePath}' after ${timeoutMs} ms.`);
    this.name = "FifoReadTimeoutError";
    this.filePath = filePath;
    this.timeoutMs = timeoutMs;
  }
}

export interface BoundedReadOptions {
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Reads a regular file or POSIX named pipe (FIFO) with a bounded timeout (`20_000 ms` default).
 * Unwritten/blocked FIFOs fail cleanly with `FifoReadTimeoutError` instead of hanging indefinitely.
 */
export async function readFileOrFifoWithTimeout(
  filePath: string,
  options: BoundedReadOptions = {},
): Promise<string> {
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_FIFO_READ_TIMEOUT_MS);
  const maxBytes = Math.max(1, options.maxBytes ?? DEFAULT_MAX_FIFO_BYTES);
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error ? options.signal.reason : new Error("Aborted");
  }

  const info = await stat(filePath);
  if (!info.isFIFO()) {
    const controller = new AbortController();
    const onAbort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new FifoReadTimeoutError(filePath, timeoutMs)), timeoutMs);
    try {
      const content = await readFile(filePath, { encoding: "utf8", signal: controller.signal });
      return Buffer.byteLength(content, "utf8") > maxBytes
        ? Buffer.from(content, "utf8").subarray(0, maxBytes).toString("utf8")
        : content;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  const handle = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const deadline = Date.now() + timeoutMs;
  const scratch = Buffer.allocUnsafe(8192);

  try {
    while (true) {
      if (options.signal?.aborted) {
        throw options.signal.reason instanceof Error ? options.signal.reason : new Error("Aborted");
      }
      let bytesRead = 0;
      let sawEagain = false;
      try {
        const result = await handle.read(scratch, 0, Math.min(scratch.length, maxBytes - totalBytes), null);
        bytesRead = result.bytesRead;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EAGAIN" || code === "EWOULDBLOCK") {
          sawEagain = true;
        } else {
          throw error;
        }
      }

      if (!sawEagain && bytesRead > 0) {
        chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
        totalBytes += bytesRead;
        if (totalBytes >= maxBytes) break;
        continue;
      }

      if (!sawEagain && bytesRead === 0 && totalBytes > 0) {
        break;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new FifoReadTimeoutError(filePath, timeoutMs);
      }
      await sleepWithAbort(Math.min(15, remaining), options.signal);
    }
  } finally {
    await handle.close();
  }

  return Buffer.concat(chunks, totalBytes).toString("utf8");
}

export interface SessionPersistenceNoticeInput {
  readonly kind: "partial_save" | "partial_resume";
  readonly sessionId: string;
  readonly affectedCount: number;
  readonly failedArtifacts?: readonly string[];
}

export interface SessionPersistenceNotice {
  readonly kind: "partial_save" | "partial_resume";
  readonly severity: "warning";
  readonly sessionId: string;
  readonly summary: string;
  readonly recoveryGuidance: string;
  readonly failedArtifacts: readonly string[];
}

/** Emits an actionable structured warning when session save or resume is partial. */
export function emitSessionPersistenceNotice(input: SessionPersistenceNoticeInput): SessionPersistenceNotice {
  const artifacts = [...(input.failedArtifacts ?? [])];
  if (input.kind === "partial_save") {
    return {
      kind: "partial_save",
      severity: "warning",
      sessionId: input.sessionId,
      summary: `Session '${input.sessionId}' saved partially (${input.affectedCount} item(s) could not be persisted).`,
      recoveryGuidance:
        "Check workspace disk space and file permissions, then re-run save or export a transcript backup before closing.",
      failedArtifacts: artifacts,
    };
  }
  return {
    kind: "partial_resume",
    severity: "warning",
    sessionId: input.sessionId,
    summary: `Session '${input.sessionId}' resumed with ${input.affectedCount} earlier message(s) unreadable or omitted.`,
    recoveryGuidance:
      "Continue in a fresh follow-up turn or inspect the archived session log on disk to recover omitted history.",
    failedArtifacts: artifacts,
  };
}
