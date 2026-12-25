import { z } from "zod";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";

/**
 * Agent tools for editable motion (specs/editable-motion.md, "Agent tools"): the
 * `interaction/motion` request an agent runtime sends to the Local Host that owns its workspace.
 * The Host answers only for the runtime's own workspace and only for a task of that workspace;
 * operations are validated again by the Host's motion store.
 */
export const MOTION_AGENT_OPERATION_KINDS = ["create", "read", "list", "edit"] as const;

const docIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/u);

export const orvletMotionOperationSchema = z.discriminatedUnion("kind", [
  // `outline` is validated by `motionOutlineSchema` on the Host; kept opaque here so the wire
  // contract does not duplicate it.
  z.object({ kind: z.literal("create"), outline: z.unknown() }).strict(),
  z.object({ kind: z.literal("read"), docId: docIdSchema }).strict(),
  z.object({ kind: z.literal("list") }).strict(),
  z
    .object({
      kind: z.literal("edit"),
      docId: docIdSchema,
      baseVersionHash: hashSchema,
      operations: z.array(z.unknown()).min(1).max(64),
      rebase: z.boolean().optional(),
    })
    .strict(),
]);
export type OrvletMotionOperation = z.infer<typeof orvletMotionOperationSchema>;

export const orvletMotionRequestParamsSchema = z
  .object({
    requestId: z.string().trim().min(1).max(256),
    sessionId: z.string().trim().min(1).max(256),
    /** Must equal the runtime's own workspace; the Host refuses any other. */
    workspace: orvletWorkspaceRefSchema,
    operation: orvletMotionOperationSchema,
  })
  .strict();
export type OrvletMotionRequestParams = z.infer<typeof orvletMotionRequestParamsSchema>;

const elementSummarySchema = z
  .object({
    id: z.string(),
    type: z.enum(["text", "shape", "chart", "image"]),
    text: z.string().optional(),
    points: z.array(z.object({ label: z.string(), value: z.number() }).strict()).optional(),
  })
  .strict();

export const orvletMotionDocumentSummarySchema = z
  .object({
    docId: docIdSchema,
    title: z.string(),
    versionHash: hashSchema,
    headHash: hashSchema,
    durationMs: z.number().int().nonnegative(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    fps: z.number().int().positive(),
    versions: z.number().int().nonnegative(),
    created: z.boolean().optional(),
    scenes: z.array(
      z
        .object({
          id: z.string(),
          name: z.string(),
          startMs: z.number().int().nonnegative(),
          durationMs: z.number().int().positive(),
          elements: z.array(elementSummarySchema),
        })
        .strict(),
    ),
  })
  .strict();
export type OrvletMotionDocumentSummary = z.infer<typeof orvletMotionDocumentSummarySchema>;

export const orvletMotionResponseSchema = z.union([
  z.object({ ok: z.literal(true), document: orvletMotionDocumentSummarySchema }).strict(),
  z
    .object({
      ok: z.literal(true),
      documents: z.array(
        z.object({ docId: docIdSchema, title: z.string(), headHash: hashSchema, durationMs: z.number().int().nonnegative() }).strict(),
      ),
    })
    .strict(),
  z
    .object({
      ok: z.literal(false),
      code: z.enum(["invalid", "stale", "conflict", "not_found", "unavailable", "failed"]),
      errorMessage: z.string().max(4_000),
      /** For `stale` and `conflict`: the current head, so the caller can read it and retry. */
      headHash: hashSchema.optional(),
    })
    .strict(),
]);
export type OrvletMotionResponse = z.infer<typeof orvletMotionResponseSchema>;
