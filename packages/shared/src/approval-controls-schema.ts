// Schemas of the approval controls in a command sandbox policy (specs/approval-controls.md).
import { z } from "zod";
import { MAX_DENY_READ_ENTRIES, denyReadEntryProblem } from "./deny-read-rules.js";
import { MAX_UNIX_SOCKET_ENTRIES, unixSocketEntryProblem } from "./unix-socket-rules.js";
import { MAX_MASKED_FILE_ENTRIES, MAX_MASKED_FILE_SPANS, maskedFileEntryProblem } from "./credential-masking.js";

/** One deny-read entry (specs/command-sandbox.md, "Deny-read rules"). */
export const denyReadEntrySchema = z
  .string()
  .trim()
  .superRefine((value, context) => {
    const problem = denyReadEntryProblem(value);
    if (problem) context.addIssue({ code: "custom", message: `deny-read entry "${value}" ${problem}` });
  });

/** Approval prompts the user can have declined automatically (specs/approval-controls.md). */
export const APPROVAL_AUTO_REJECT_KINDS = ["network", "outside-write", "outside-read", "mcp", "sandbox-escalation", "rule-ask"] as const;
export const approvalAutoRejectKindSchema = z.enum(APPROVAL_AUTO_REJECT_KINDS);
export type ApprovalAutoRejectKind = z.infer<typeof approvalAutoRejectKindSchema>;


/** One Unix-domain socket entry (specs/command-sandbox.md, "Unix sockets"). */
export const unixSocketEntrySchema = z
  .string()
  .trim()
  .superRefine((value, context) => {
    const problem = unixSocketEntryProblem(value);
    if (problem) context.addIssue({ code: "custom", message: `Unix socket entry "${value}" ${problem}` });
  });

/** One credential file masked for sandboxed commands (specs/command-sandbox.md, "Credential masking"). */
export const maskedFileEntrySchema = z
  .object({ path: z.string().trim().min(1), spans: z.array(z.string()).max(MAX_MASKED_FILE_SPANS).optional() })
  .strict()
  .superRefine((value, context) => {
    const problem = maskedFileEntryProblem(value);
    if (problem) context.addIssue({ code: "custom", message: `masked file ${problem}` });
  });

export const denyReadListSchema = z.array(denyReadEntrySchema).max(MAX_DENY_READ_ENTRIES).optional();

/** The approval-control fields of a command sandbox policy. */
export const approvalControlsPolicyShape = {
    /** Paths no file tool or sandboxed command may read (specs/command-sandbox.md, "Deny-read rules"). */
    denyRead: denyReadListSchema,
    /** Unix-domain sockets sandboxed commands may connect to, such as the Docker socket (specs/command-sandbox.md, "Unix sockets"). */
    allowUnixSockets: z.array(unixSocketEntrySchema).max(MAX_UNIX_SOCKET_ENTRIES).optional(),
    /** Unix-domain sockets sandboxed commands may never connect to; wins over `allowUnixSockets`. */
    denyUnixSockets: z.array(unixSocketEntrySchema).max(MAX_UNIX_SOCKET_ENTRIES).optional(),
    /** Credential files sandboxed commands cannot read but receive a masked copy of (row 1809). */
    maskedFiles: z.array(maskedFileEntrySchema).max(MAX_MASKED_FILE_ENTRIES).optional(),
    /** Opt-in memory cap in MB for agent-run shell commands: a command above it is stopped (row 1845). */
    memoryLimitMb: z.number().int().min(256).max(1_048_576).optional(),
    /** Stop idle background shell commands when the machine is under memory pressure (row 1845). */
    reapIdleShells: z.boolean().optional(),
    /** File reads outside the project folders: `ask` (default; Full access does not ask), `always-ask` (also in Full access) or `block` in every mode (specs/approval-controls.md). */
    outsideReads: z.enum(["ask", "always-ask", "block"]).optional(),
    /** File changes outside the project folders: `ask` (default) or `block` in every mode (specs/approval-controls.md). */
    outsideWrites: z.enum(["ask", "block"]).optional(),
    /** Permanent deletions: `ask` (default) in every mode except Turbo, or `mode` to let the mode decide (specs/approval-controls.md). */
    deletions: z.enum(["ask", "mode"]).optional(),
    /** Approval prompt kinds declined automatically with a reason to the model (specs/approval-controls.md). */
    autoReject: z.array(approvalAutoRejectKindSchema).max(APPROVAL_AUTO_REJECT_KINDS.length).optional(),
};
