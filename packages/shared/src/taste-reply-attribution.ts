import { z } from "zod";

const MAX_PREFERENCES = 128;
const preferenceSchema = z.object({ id: z.string().min(1).max(80), text: z.string().min(1).max(300) }).strict();
/** Host-frozen contribution; missing means an older or incomplete materialization. */
export const tasteInstructionSnapshotSchema = z.object({
  contributionText: z.string().max(24_000),
  preferences: z.array(preferenceSchema).max(MAX_PREFERENCES),
}).strict();
export type TasteInstructionSnapshot = z.infer<typeof tasteInstructionSnapshotSchema>;

/** A durable fact about one assistant response's actual request, not the current profile. */
export const tasteReplyAttributionSchema = z.object({
  version: z.literal(1),
  source: z.enum(["workspace-instructions", "external-agent"]),
  instructionHash: z.string().regex(/^[a-f0-9]{64}$/u),
  preferences: z.array(preferenceSchema).max(MAX_PREFERENCES),
}).strict();
export type TasteReplyAttribution = z.infer<typeof tasteReplyAttributionSchema>;
