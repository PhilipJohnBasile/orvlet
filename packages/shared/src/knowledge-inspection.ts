import { z } from "zod";
import { KNOWLEDGE_RESULT_TEXT_MAX_CHARS } from "./knowledge.js";

export const KNOWLEDGE_INSPECTION_PAGE_SIZE = 20;
export const KNOWLEDGE_INSPECTION_MAX_PAGE_SIZE = 50;
const revision = z.string().regex(/^[a-f0-9]{64}$/u);
const workspace = z.strictObject({
  workspacePath: z.string().min(1).max(4_096),
  workspaceIdentity: z.string().max(4_096).optional(),
  remoteSessionId: z.string().max(256).optional(),
});

export const knowledgeInspectionRequestSchema = z.strictObject({
  workspace: workspace.nullable(),
  collectionId: z.string().regex(/^kc_[A-Za-z0-9-]{8,64}$/u),
  filePath: z.string().min(1).max(4_096).optional(),
  filter: z.string().max(256).optional(),
  offset: z.number().int().min(0).max(100_000).default(0),
  limit: z
    .number()
    .int()
    .min(1)
    .max(KNOWLEDGE_INSPECTION_MAX_PAGE_SIZE)
    .default(KNOWLEDGE_INSPECTION_PAGE_SIZE),
  revision: revision.optional(),
  view: z.enum(["passages", "relationships"]).optional(),
});
export type KnowledgeInspectionRequest = z.input<typeof knowledgeInspectionRequestSchema>;

const file = z.strictObject({
  path: z.string().min(1).max(4_096),
  kind: z.enum(["text", "pdf", "office", "image", "zim"]),
  sha256: revision,
  chunks: z.number().int().nonnegative(),
  pageCount: z.number().int().nonnegative().optional(),
  ocrPages: z.number().int().nonnegative().optional(),
});
const chunk = z.strictObject({
  ordinal: z.number().int().positive(),
  startLine: z.number().int().nonnegative(),
  endLine: z.number().int().nonnegative(),
  page: z.number().int().positive().optional(),
  pageNumber: z.number().int().positive().optional(),
  slideNumber: z.number().int().positive().optional(),
  charStart: z.number().int().nonnegative().optional(),
  charEnd: z.number().int().nonnegative().optional(),
  byteStart: z.number().int().nonnegative().optional(),
  byteEnd: z.number().int().nonnegative().optional(),
  contentSha256: revision.optional(),
  heading: z.string().max(KNOWLEDGE_RESULT_TEXT_MAX_CHARS).optional(),
  text: z.string().max(KNOWLEDGE_RESULT_TEXT_MAX_CHARS),
});
const page = {
  collectionId: z.string().max(67),
  collectionName: z.string().max(80),
  revision,
  indexedAt: z.number().finite(),
  chunkingVersion: z.number().int(),
  offset: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
};
const date = z.number().finite().positive().max(8_640_000_000_000_000);
const source = z.strictObject({
  id: z.string().regex(/^source_\d+$/u),
  path: z.string().min(1).max(4_096),
  kind: z.enum(["folder", "file"]),
  files: z.number().int().nonnegative(),
  chunks: z.number().int().nonnegative(),
  refreshedAt: date.optional(),
});
const relatedFile = file.extend({ sourceIds: z.array(source.shape.id).max(50) });
const relatedChunk = chunk.omit({ text: true }).extend({
  previousOrdinal: z.number().int().positive().optional(),
  nextOrdinal: z.number().int().positive().optional(),
});
const timeline = z.strictObject({
  kind: z.enum(["snapshot", "source"]),
  at: date,
  sourceId: source.shape.id.optional(),
  files: z.number().int().positive(),
  chunks: z.number().int().nonnegative(),
});
export const knowledgeInspectionResponseSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("not-indexed") }),
  z.strictObject({ status: z.literal("stale") }),
  z.strictObject({
    status: z.literal("files"),
    ...page,
    files: z.array(file).max(KNOWLEDGE_INSPECTION_MAX_PAGE_SIZE),
  }),
  z.strictObject({
    status: z.literal("chunks"),
    ...page,
    file,
    chunks: z.array(chunk).max(KNOWLEDGE_INSPECTION_MAX_PAGE_SIZE),
  }),
  z.strictObject({
    status: z.literal("relationships"),
    ...page,
    scope: z.enum(["workspace", "global"]),
    workspaceKey: z.string().max(4_096).optional(),
    sources: z.array(source).max(50),
    file: relatedFile.optional(),
    files: z.array(relatedFile).max(KNOWLEDGE_INSPECTION_MAX_PAGE_SIZE),
    chunks: z.array(relatedChunk).max(KNOWLEDGE_INSPECTION_MAX_PAGE_SIZE),
    timeline: z.array(timeline).max(51),
    undatedFiles: z.number().int().nonnegative(),
    undatedSources: z.number().int().nonnegative(),
    unindexedSources: z.number().int().nonnegative(),
  }),
]);
export type KnowledgeInspectionResponse = z.infer<typeof knowledgeInspectionResponseSchema>;
export type KnowledgeRelationshipsResponse = Extract<
  KnowledgeInspectionResponse,
  { status: "relationships" }
>;
