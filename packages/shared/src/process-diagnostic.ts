import { z } from "zod";

// Early start or failure of the contract stdout Not available, the process of diagnosis is used independently stderr single contract.
export const ORVLET_PROCESS_DIAGNOSTIC_PREFIX = "[orvlet-process-exception] ";
export const ORVLET_PROCESS_DIAGNOSTIC_NAME_MAX_CHARS = 128;
export const ORVLET_PROCESS_DIAGNOSTIC_MESSAGE_MAX_CHARS = 4_000;
export const ORVLET_PROCESS_DIAGNOSTIC_STACK_MAX_CHARS = 16_000;
export const ORVLET_PROCESS_DIAGNOSTIC_MAX_LINE_CHARS = 128 * 1024;
export const ORVLET_AGENT_LIFECYCLE_LOG_MARKER = "[orvlet-agent-lifecycle-reported]";

const processErrorKindSchema = z.enum(["uncaughtException", "unhandledRejection"]);
export const orvletProcessDiagnosticSchema = z
  .object({
    version: z.literal(1),
    errorId: z.uuid(),
    kind: processErrorKindSchema,
    origin: processErrorKindSchema,
    name: z.string().min(1).max(ORVLET_PROCESS_DIAGNOSTIC_NAME_MAX_CHARS),
    message: z.string().max(ORVLET_PROCESS_DIAGNOSTIC_MESSAGE_MAX_CHARS),
    stack: z.string().max(ORVLET_PROCESS_DIAGNOSTIC_STACK_MAX_CHARS).optional(),
    occurredAt: z.number().int().nonnegative(),
  })
  .strict();
export type OrvletProcessDiagnostic = z.infer<typeof orvletProcessDiagnosticSchema>;

export function parseOrvletProcessDiagnostic(line: string): OrvletProcessDiagnostic | undefined {
  if (
    !line.startsWith(ORVLET_PROCESS_DIAGNOSTIC_PREFIX) ||
    line.length > ORVLET_PROCESS_DIAGNOSTIC_MAX_LINE_CHARS
  ) {
    return undefined;
  }
  try {
    const result = orvletProcessDiagnosticSchema.safeParse(
      JSON.parse(line.slice(ORVLET_PROCESS_DIAGNOSTIC_PREFIX.length)),
    );
    return result.success ? result.data : undefined;
  } catch {
    // Diagnostic sideways may not interrupt business agreements or withdraw from processing due to damage to it.
    return undefined;
  }
}
