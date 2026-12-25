import { z } from "zod";

export const stageSchema = z.enum(["router", "interview", "question-skill", "question", "create", "read", "write", "alternatives", "research", "research-save", "corrections", "review", "activate", "resume", "paused", "done"]);
export type Stage = z.infer<typeof stageSchema>;
export const guardStateSchema = z.object({
  stage: stageSchema, section: z.number().int().min(0).max(4), specId: z.string().optional(),
  saved: z.string().max(262144), reviewed: z.string().max(262144), revising: z.boolean(),
  unconfirmed: z.boolean(), depth: z.enum(["light", "full", "adaptive"]),
  writingSkillLoaded: z.boolean().default(false), correctionResolutionHash: z.string().default(""),
  corrections: z.array(z.string().max(100000)).max(64), researchSkipped: z.boolean(),
  evidence: z.array(z.object({ url: z.string().url(), text: z.string().max(16000) }).strict()).max(8),
  resumeStage: stageSchema.optional(),
  pending: z.object({ tool: z.enum(["SpecCreate", "Write", "SpecEditFrontmatter"]), contentHash: z.string().optional(), id: z.string().optional() }).strict().optional(),
}).strict();
export type GuardState = z.infer<typeof guardStateSchema>;
export const checkpointSchema = z.object({
  version: z.literal(1), sessionId: z.string(), directory: z.string(), workspaceKey: z.string(),
  branchGeneration: z.number().int().min(0), revision: z.number().int().positive(), state: guardStateSchema,
}).strict();
export const INTERVIEW_ENTRY = "runtime/project_interview";
