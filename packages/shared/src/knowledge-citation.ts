import { z } from "zod";
import { knowledgeInspectionRequestSchema } from "./knowledge-inspection.js";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";

export const KNOWLEDGE_CITATION_INSPECT_METHOD = "interaction/inspectKnowledgeCitation";
export const knowledgeCitationInspectParamsSchema = z.strictObject({
  workspace: orvletWorkspaceRefSchema,
  sessionId: z.string().min(1).max(200),
  request: knowledgeInspectionRequestSchema,
});

export const knowledgeCitationSourceSchema = z.strictObject({
  collectionId: z.string().regex(/^kc_[A-Za-z0-9-]{8,64}$/u),
  collectionName: z.string().max(80),
  path: z.string().min(1).max(4096),
  indexRevision: z.string().regex(/^[a-f0-9]{64}$/u),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  chunkOrdinal: z.number().int().positive().max(100_000),
  page: z.number().int().positive().optional(),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
});
export type KnowledgeCitationSource = z.infer<typeof knowledgeCitationSourceSchema>;
export interface KnowledgeCitationReference { path: string; page?: number; startLine: number; endLine: number }

/** Only the explicit path/page/line format; a bare [n] cannot identify a passage across searches. */
export function extractKnowledgeCitations(answer: string): KnowledgeCitationReference[] {
  const pattern = /(?:`([^`\n]{1,4096})`|((?:\/~?|~\/)[^\n`]{1,4095}?|[A-Za-z0-9_.@+-]+\/[^\n`]{1,4095}?|[A-Za-z0-9_@+-]+\.[A-Za-z0-9_.+-]+)),\s*(?:page\s+(\d+),\s*)?lines?\s+(\d+)(?:\s*[-–]\s*(\d+))?/gu;
  const result: KnowledgeCitationReference[] = [];
  const seen = new Set<string>();
  for (const match of answer.slice(0, 200_000).matchAll(pattern)) {
    const path = (match[1] ?? match[2]!).trim();
    const page = match[3] ? Number(match[3]) : undefined;
    const startLine = Number(match[4]);
    const endLine = Number(match[5] ?? match[4]);
    if (startLine < 1 || endLine < startLine || endLine > 10_000_000 || (page !== undefined && (page < 1 || page > 2_000))) continue;
    const entry = { path, ...(page === undefined ? {} : { page }), startLine, endLine };
    const key = JSON.stringify(entry);
    if (!seen.has(key)) { result.push(entry); seen.add(key); }
    if (result.length === 64) break;
  }
  return result;
}
