// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Chunk-boundary-safe PTY stream interceptor for Pi `OSC 7577` program-resume sequences
// (#3401, specs/council-cpu-cli-proof-and-owner-preflight.md).
import {
  OSC7577_CODE,
  parseOsc7577Resume,
  serializeOsc7577Resume,
  type Osc7577ResumePayload,
} from "@orvlet/shared/cli-and-ops/terminal-osc7577-and-notices";

const ESC = "\u001b";
const BEL = "\u0007";
const OSC7577_PREFIX = `${ESC}]${OSC7577_CODE};`;

export const OSC7577_MAX_SEQUENCE_CHARS = 4096;

export type Osc7577MalformedReason =
  | "rejected_payload"
  | "unexpected_escape"
  | "sequence_too_long"
  | "unterminated_at_eof";

export interface Osc7577StreamInterceptorOptions {
  readonly onResume?: (payload: Osc7577ResumePayload) => void;
  readonly onMalformed?: (reason: Osc7577MalformedReason) => void;
  readonly maxSequenceChars?: number;
}

export interface Osc7577StreamInterceptor {
  /** Scans a decoded PTY text chunk, firing callbacks for `OSC 7577` frames and returning visible output. */
  push(chunk: string): string;
  /** Releases any pending incomplete prefix or unterminated sequence on PTY EOF/dispose. */
  flush(): string;
  /** True when a partial prefix or in-flight `OSC 7577` sequence is currently buffered. */
  readonly hasPending: boolean;
}

/**
 * Stateful, linear-time `OSC 7577` PTY stream interceptor.
 *
 * - Reassembles `\x1b]7577;...\x07` and `\x1b]7577;...\x1b\\` across arbitrary chunk boundaries.
 * - Strips valid and rejected terminated `OSC 7577` sequences (such as payloads smuggling
 *   `token=` or `OSC7577_TOKEN=`) from visible terminal output so secrets never reach scrollback.
 * - Bounds unterminated sequences at `maxSequenceChars` (default 4,096) so corrupted escapes never
 *   stall or grow memory without bound.
 */
export function createOsc7577StreamInterceptor(
  options: Osc7577StreamInterceptorOptions,
): Osc7577StreamInterceptor {
  const maxSequenceChars = Math.max(
    OSC7577_PREFIX.length + 2,
    Math.min(OSC7577_MAX_SEQUENCE_CHARS, options.maxSequenceChars ?? OSC7577_MAX_SEQUENCE_CHARS),
  );

  let mode: "normal" | "prefix" | "capture" = "normal";
  let buffer = "";
  let pendingEscInCapture = false;

  const finalizeTerminated = (sequence: string): void => {
    const parsed = parseOsc7577Resume(sequence);
    if (parsed) {
      options.onResume?.(parsed);
    } else {
      options.onMalformed?.("rejected_payload");
    }
  };

  return {
    push(chunk: string): string {
      if (chunk.length === 0) return "";
      let out = "";
      let i = 0;

      while (i < chunk.length) {
        if (mode === "normal") {
          const escIdx = chunk.indexOf(ESC, i);
          if (escIdx < 0) {
            out += i === 0 ? chunk : chunk.slice(i);
            break;
          }
          if (escIdx > i) {
            out += chunk.slice(i, escIdx);
          }
          buffer = ESC;
          mode = "prefix";
          i = escIdx + 1;
          continue;
        }

        const ch = chunk[i]!;

        if (mode === "prefix") {
          const expected = OSC7577_PREFIX[buffer.length];
          if (ch === expected) {
            buffer += ch;
            i += 1;
            if (buffer.length === OSC7577_PREFIX.length) {
              mode = "capture";
              pendingEscInCapture = false;
            }
          } else {
            // Not an OSC 7577 prefix (e.g., CSI `\x1b[...` or OSC 0 `\x1b]0;...`): pass through intact.
            out += buffer;
            buffer = "";
            mode = "normal";
            // Re-evaluate `ch` in normal mode in case `ch` is itself a new ESC.
          }
          continue;
        }

        // mode === "capture"
        if (pendingEscInCapture) {
          pendingEscInCapture = false;
          if (ch === "\\") {
            const sequence = `${buffer}${ch}`;
            buffer = "";
            mode = "normal";
            i += 1;
            finalizeTerminated(sequence);
          } else {
            // An unescaped ESC interrupted an unclosed OSC 7577 sequence: drop the malformed
            // OSC 7577 body and restart scanning from the new ESC so subsequent ANSI escapes survive.
            options.onMalformed?.("unexpected_escape");
            buffer = ESC;
            mode = "prefix";
            // Re-evaluate `ch` in prefix mode.
          }
          continue;
        }

        if (ch === BEL) {
          const sequence = `${buffer}${ch}`;
          buffer = "";
          mode = "normal";
          i += 1;
          finalizeTerminated(sequence);
          continue;
        }

        if (ch === ESC) {
          buffer += ch;
          pendingEscInCapture = true;
          i += 1;
          if (buffer.length > maxSequenceChars) {
            options.onMalformed?.("sequence_too_long");
            out += buffer;
            buffer = "";
            mode = "normal";
            pendingEscInCapture = false;
          }
          continue;
        }

        buffer += ch;
        i += 1;
        if (buffer.length > maxSequenceChars) {
          options.onMalformed?.("sequence_too_long");
          out += buffer;
          buffer = "";
          mode = "normal";
        }
      }

      return out;
    },

    flush(): string {
      if (buffer.length === 0) return "";
      const tail = buffer;
      const wasCapture = mode === "capture";
      buffer = "";
      mode = "normal";
      pendingEscInCapture = false;
      if (wasCapture) {
        options.onMalformed?.("unterminated_at_eof");
      }
      return tail;
    },

    get hasPending(): boolean {
      return buffer.length > 0;
    },
  };
}

/** Re-validates a decoded OSC 7577 payload object through the wire codec; returns null on invalid input. */
export function validateOsc7577ResumePayload(raw: unknown): Osc7577ResumePayload | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as Partial<Osc7577ResumePayload>;
  if (
    typeof candidate.sessionId !== "string" ||
    typeof candidate.profile !== "string" ||
    !Array.isArray(candidate.toolRestrictions) ||
    !candidate.toolRestrictions.every((item): item is string => typeof item === "string") ||
    typeof candidate.tokenPresent !== "boolean" ||
    (candidate.cwd !== undefined && typeof candidate.cwd !== "string")
  ) {
    return null;
  }
  try {
    return parseOsc7577Resume(
      serializeOsc7577Resume({
        sessionId: candidate.sessionId,
        profile: candidate.profile,
        toolRestrictions: candidate.toolRestrictions,
        ...(candidate.cwd !== undefined ? { cwd: candidate.cwd } : {}),
        tokenPresent: candidate.tokenPresent,
      }),
    );
  } catch {
    return null;
  }
}
