import { z } from "zod";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";

// UserTerminalRead (specs/interactive-terminals.md, "Reading the user's terminal"): agent → owning
// Host reverse request for the recent output of the user's integrated terminals of this project.

export const USER_TERMINAL_READ_DEFAULT_LINES = 100;
export const USER_TERMINAL_READ_MAX_LINES = 500;
/** Characters of output returned at most, after the line limit. */
export const USER_TERMINAL_READ_MAX_CHARS = 60_000;

export const orvletUserTerminalReadRequestParamsSchema = z
  .object({
    requestId: z.string().trim().min(1).max(256),
    sessionId: z.string().trim().min(1).max(256),
    /** Must equal the runtime's own workspace; the Host refuses any other. */
    workspace: orvletWorkspaceRefSchema,
    /** A terminal of this project; absent means the one the user used last. */
    terminalId: z.string().trim().min(1).max(64).optional(),
    maxLines: z.number().int().min(1).max(USER_TERMINAL_READ_MAX_LINES),
  })
  .strict();
export type OrvletUserTerminalReadRequestParams = z.infer<typeof orvletUserTerminalReadRequestParamsSchema>;

export const orvletUserTerminalSummarySchema = z
  .object({
    terminalId: z.string().min(1),
    cwd: z.string(),
    /** ISO time of the user's last input, or of the terminal's start when it had none. */
    lastUsedAt: z.string(),
  })
  .strict();
export type OrvletUserTerminalSummary = z.infer<typeof orvletUserTerminalSummarySchema>;

export const orvletUserTerminalReadResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      terminals: z.array(orvletUserTerminalSummarySchema).max(50),
      /** The terminal that was read; absent when the project has no open terminal. */
      terminalId: z.string().optional(),
      /** Output with control sequences removed, oldest line first. */
      lines: z.array(z.string()),
      /** Older output exists that was not returned. */
      truncated: z.boolean(),
    })
    .strict(),
  z.object({ ok: z.literal(false), errorMessage: z.string() }).strict(),
]);
export type OrvletUserTerminalReadResponse = z.infer<typeof orvletUserTerminalReadResponseSchema>;

// Interrupted-turn terminal receipt (specs/interrupted-terminal-scrollback-v153-row-1230.md): agent →
// owning Host, read-only, once per detected interruption anchor. The Host answers for open terminals
// of the runtime's own workspace key only, newest user input first, redacted and bounded.
export const INTERRUPTED_TERMINAL_RECEIPT_MAX_TABS = 4;
export const INTERRUPTED_TERMINAL_RECEIPT_MAX_CHARS = 4_000;
export const INTERRUPTED_TERMINAL_RECEIPT_MAX_LABEL_CHARS = 120;

export const orvletInterruptedTerminalSnapshotRequestParamsSchema = z
  .object({
    requestId: z.string().trim().min(1).max(256),
    sessionId: z.string().trim().min(1).max(256),
    /** Must equal the runtime's own workspace; the Host refuses any other. */
    workspace: orvletWorkspaceRefSchema,
  })
  .strict();
export type OrvletInterruptedTerminalSnapshotRequestParams = z.infer<
  typeof orvletInterruptedTerminalSnapshotRequestParamsSchema
>;

export const orvletInterruptedTerminalTabSchema = z
  .object({
    terminalId: z.string().min(1).max(64),
    label: z.string().max(INTERRUPTED_TERMINAL_RECEIPT_MAX_LABEL_CHARS),
    outputTail: z.string().max(INTERRUPTED_TERMINAL_RECEIPT_MAX_CHARS),
    truncated: z.boolean(),
  })
  .strict();
export type OrvletInterruptedTerminalTab = z.infer<typeof orvletInterruptedTerminalTabSchema>;

export const orvletInterruptedTerminalSnapshotResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      /** Null when the workspace has no open terminal with output. */
      snapshot: z
        .object({
          capturedAt: z.number().int().nonnegative(),
          terminals: z.array(orvletInterruptedTerminalTabSchema).min(1).max(INTERRUPTED_TERMINAL_RECEIPT_MAX_TABS),
        })
        .strict()
        .nullable(),
    })
    .strict(),
  z.object({ ok: z.literal(false), errorMessage: z.string() }).strict(),
]);
export type OrvletInterruptedTerminalSnapshotResponse = z.infer<typeof orvletInterruptedTerminalSnapshotResponseSchema>;
