// ============================================================
// The user product (`artifact`) convention dictionary
// ============================================================
// ⚠ The term:
// This module's artifact is the **user-visible product published by the script `artifact.*`** — a document, a markdown section,
// or a flow feed preset by `report`. It differs from `workflow-artifact.ts` in the same directory (the number in
// `serializeWorkflowArtifact` is **not the same thing**: that artifact is the engine-internal "Scripture Top Return Value"
// the filename (`RunSettlement.artifact`) being what is given by the **model**); the two documents differ by just one s. When reading the code
// Distinguish these cases using this comment, not the filename.
//
// This module is only schema + three v4 query/result shapes. The elements of **the summary** on the state key
// (`workflowRuns[].artifacts`) stay here and not in workflow-runs.ts: they are shared by three queries
// `kind`'s title and the "not carrying" spec, neither with bits nor with items. This cutting rule dissolves two places, early and late.
//
// Layer: the bits never enter any schema (except `workflowRunArtifactRead`, one piece of base64 at a time).
// The authority is the journal — `workflowRuns.artifacts` is a sign of "no change".

import { z } from "zod";

import { PROTOCOL_V4_LIMITS } from "./core.js";

/**
 * The user's product type, i.e. the `artifact.*` facade with six members.
 *
 * The two members of the group (`file` / `markdown`) have bytes and version history; the preset labels
 * (`chart` / `table` / `metrics` / `board`) have no bytes — each is just a tag.
 * `report` journal (the sign is the project's journal).
 *
 * Closing the set. The added value is that it is **Destroyable**, the same class as the legacy rejection and `workflowRuns[].status`.
 */
export const workflowRunArtifactKindSchema = z.enum([
  "file",
  "markdown",
  "chart",
  "table",
  "metrics",
  "board",
]);
export type WorkflowRunArtifactKind = z.infer<typeof workflowRunArtifactKindSchema>;

/** Exposes the above product fields to the outside world. The numbers are contracts — the engine side has the same name `ARTIFACT_CAPS`. */
export const WORKFLOW_ARTIFACT_LIMITS = {
  maxIdLength: 64,
  maxTitleLength: 120,
  maxDescriptionLength: 500,
  /** At most 16 versions per artifact (`ARTIFACT_CAPS.maxVersionsPerArtifact`). */
  maxVersions: 16,
  /** `workflowRunArtifactData` the page of the article;`limit` The line is on the side of the network. */
  maxItemsPerPage: 500,
  /** Number of pages missing (no callers) limit It is used by the network). */
  defaultItemsPerPage: 200,
} as const;

/**
 * An artifact version **from data** (journal `dwf_node.result_json` on `ArtifactVersionRecord`); the
 * zod schema is not here — `uri` points to the tool-artifact store, fetched via
 * `workflowRunArtifactRead`.
 *
 * `publishedAt` **must be filled**: the driver records `Date.now()` for each (the engine
 * has no clock, so on the plain TS side the type is still optional). It must be filled here — the "version moment" in the contract is
 * hard at the boundary, so the UI version step never receives an undefined.
 */
export const workflowRunArtifactVersionSchema = z
  .object({
    version: z.number().int().positive().max(WORKFLOW_ARTIFACT_LIMITS.maxVersions),
    title: z.string().min(1).max(WORKFLOW_ARTIFACT_LIMITS.maxTitleLength).optional(),
    description: z.string().min(1).max(WORKFLOW_ARTIFACT_LIMITS.maxDescriptionLength).optional(),
    contentType: z.string().min(1).max(128).optional(),
    /** This version is store The number of bytes (the content members only have). */
    bytes: z.number().int().nonnegative().optional(),
    /** store of `orvlet-artifact://…`; **Only give CLI side use**, The model and renderer I cannot read it all. */
    uri: z.string().min(1).max(512).optional(),
    /** Workspace relative original path (`file` there is only) — the card
     * ’shows on workspace ’is positioned on it. */
    sourcePath: z.string().min(1).max(1024).optional(),
    /** Pre-signed signals spec (canonical). The form of UI The four renderers explain each other, the protocol is not repeated. */
    spec: z.unknown().optional(),
    /** The time of publication ( epoch in a millisecond). */
    publishedAt: z.number().int().nonnegative(),
    /** This version belongs to run the delivery; engine cover, press id to stick. */
    primary: z.literal(true).optional(),
  })
  .strict();
export type WorkflowRunArtifactVersion = z.infer<typeof workflowRunArtifactVersionSchema>;

/**
 * **All** versions of one artifact + its label report count. An element of the `workflowRunArtifacts` query,
 * read for cold recovery and central detail durable reads.
 *
 * The top level `title` / `description` / `contentType` / `sourcePath` / `spec` take **the latest version's** value:
 * a reader concerned with "what's now" doesn't have to open `versions` itself. Matches the contract's
 * `DynamicWorkflowRunArtifact` (the TS mirror side).
 */
export const workflowRunArtifactSchema = z
  .object({
    id: z.string().min(1).max(WORKFLOW_ARTIFACT_LIMITS.maxIdLength),
    kind: workflowRunArtifactKindSchema,
    title: z.string().min(1).max(WORKFLOW_ARTIFACT_LIMITS.maxTitleLength).optional(),
    description: z.string().min(1).max(WORKFLOW_ARTIFACT_LIMITS.maxDescriptionLength).optional(),
    contentType: z.string().min(1).max(128).optional(),
    sourcePath: z.string().min(1).max(1024).optional(),
    spec: z.unknown().optional(),
    /** The latest version (= `versions` The final item version). */
    version: z.number().int().positive().max(WORKFLOW_ARTIFACT_LIMITS.maxVersions),
    /** Updated version: Failed release**Not in**Here: Failure is not recognized id / Type of / The version. */
    versions: z.array(workflowRunArtifactVersionSchema).max(WORKFLOW_ARTIFACT_LIMITS.maxVersions),
    /** hit this id The label `report` Number of items (the amount of data on the pre-set sheet; content product consistency) 0). */
    itemCount: z.number().int().nonnegative(),
    /** run Delivery (up to one item); the list leads to it. */
    primary: z.literal(true).optional(),
  })
  .strict();
export type WorkflowRunArtifact = z.infer<typeof workflowRunArtifactSchema>;

/**
 * Elements of `workflowRuns[].artifacts`: **only the latest version's data**.
 *
 * Intentionally omits `versions` / `spec` / `sourcePath` / `uri`, and no bytes or content: this is a high-frequency state key,
 * and its readers only need to know "which artifacts, now at which version, changed or not".
 * (`workflowRunArtifacts` full data, `workflowRunArtifactData` takes the batch,
 * `workflowRunArtifactRead` fetches on demand — the source of truth is always the journal.)
 *
 * `itemCount`'s job here is an **update signal**: a watcher sees it change and bumps `afterSequence`.
 * Carrying the label report's original value would blow up the quick snapshot at 256 lines × 32KB, worst case ~2MB.
 */
export const workflowRunArtifactSummarySchema = z
  .object({
    id: z.string().min(1).max(WORKFLOW_ARTIFACT_LIMITS.maxIdLength),
    kind: workflowRunArtifactKindSchema,
    title: z.string().min(1).max(WORKFLOW_ARTIFACT_LIMITS.maxTitleLength).optional(),
    version: z.number().int().positive().max(WORKFLOW_ARTIFACT_LIMITS.maxVersions),
    contentType: z.string().min(1).max(128).optional(),
    bytes: z.number().int().nonnegative().optional(),
    itemCount: z.number().int().nonnegative().optional(),
    /** run Delivery (up to one item) UI It is in line with the form of choice; the absence is not. */
    primary: z.literal(true).optional(),
  })
  .strict();
export type WorkflowRunArtifactSummary = z.infer<typeof workflowRunArtifactSummarySchema>;

// ── v4 query ①: workflowRunArtifacts (List of Products)──
// and workflowRunEvents Same family: read-only, unstated, time-consuming and safe, deliberately not v4 command.
// The same**not carrying** atSeq / atLogEpoch: Reading is journal, and conversation log No matter, no antiquity
// (The full argument transport.ts by R workflowRunEvents Results schema The following note).
// New methods of natural steering safety — the old desk doesn’t call it
// at all.
export const v4ConversationWorkflowRunArtifactsParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    runId: z.string().min(1),
  })
  .strict();
export type V4ConversationWorkflowRunArtifactsParams = z.infer<
  typeof v4ConversationWorkflowRunArtifactsParamsSchema
>;

export const v4ConversationWorkflowRunArtifactsResultSchema = z
  .object({
    /** The first appearance (= journal Re should id Article 1 artifact to do ordinal). */
    artifacts: z.array(workflowRunArtifactSchema),
  })
  .strict();
export type V4ConversationWorkflowRunArtifactsResult = z.infer<
  typeof v4ConversationWorkflowRunArtifactsResultSchema
>;

// ── v4 query ②: workflowRunArtifactData (Pre-set number of signs)──
// intentionally**not reused** workflowRunEvents: To turn the whole journal Find out one id The article.
// cursor = journal sequence (with the same log of events,`afterSequence` Strictly greater than that).
export const v4ConversationWorkflowRunArtifactDataParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    runId: z.string().min(1),
    artifactId: z.string().min(1).max(WORKFLOW_ARTIFACT_LIMITS.maxIdLength),
    /** Only take sequence Strictly greater than the item of that value; the lack is taken from the head. */
    afterSequence: z.number().int().nonnegative().optional(),
    /** Lack of province 200, ↓ [1, 500] — both are performed on the
     * gateway side (the storage layer cannot be self-made page size, nor
     * should it be refined). */
    limit: z.number().int().positive().max(WORKFLOW_ARTIFACT_LIMITS.maxItemsPerPage).optional(),
  })
  .strict();
export type V4ConversationWorkflowRunArtifactDataParams = z.infer<
  typeof v4ConversationWorkflowRunArtifactDataParamsSchema
>;

export const v4ConversationWorkflowRunArtifactDataResultSchema = z
  .object({
    items: z.array(
      z
        .object({
          /** Journal sequence — return to `afterSequence` it is the next
           * page. */
          sequence: z.number().int().nonnegative(),
          /** Producing the purpose report Site (such as `report#1`). */
          siteId: z.string().min(1).max(64),
          ordinal: z.number().int().nonnegative(),
          /**
           * The original value,**Do not make pre-series**: The pure function of the label should be counted according to the field route
           * (`ChartSpec.x.field` form as "timing.after"), Get a piece pretty JSON The text cannot be taken.
           * Only one online has been `REPORT_CAPS.maxItemSerializedBytes`(32KB)The incident is bordered
           * Double warranty is that there is no longer a level of limit.
           */
          item: z.unknown(),
        })
        .strict(),
    ),
    /** This page is full limit And there are still articles behind (the internet gate takes more one judgment). */
    hasMore: z.boolean(),
  })
  .strict();
export type V4ConversationWorkflowRunArtifactDataResult = z.infer<
  typeof v4ConversationWorkflowRunArtifactDataResultSchema
>;

// ── v4 query ③: workflowRunArtifactRead (The content of the product)──
// **by letter `v4AttachmentRead*`**: ≤ 512 KiB One of them ( PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes,
// the same, not the same, host→CLI Every request ≤ 1 MiB There is proof that it is used.
//
// intentionally not reused attachmentRead It: It is based on conversation of user row Authorized, and the product is not hanging on any news
// Authorized chain CLI The side: sessionId Must be that run of parentSessionId ∧
// (artifactId, version) in journal There is completed to ⇒ Only take on uri Go to store to read.
// Renderer anything that comes id **never** become a direct path — and
// attachmentRead the same discipline.
export const v4ConversationWorkflowRunArtifactReadParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    runId: z.string().min(1),
    artifactId: z.string().min(1).max(WORKFLOW_ARTIFACT_LIMITS.maxIdLength),
    version: z.number().int().positive().max(WORKFLOW_ARTIFACT_LIMITS.maxVersions),
    offset: z.number().int().nonnegative(),
    limit: z.number().int().positive().max(PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes),
  })
  .strict();
export type V4ConversationWorkflowRunArtifactReadParams = z.infer<
  typeof v4ConversationWorkflowRunArtifactReadParamsSchema
>;

export const v4ConversationWorkflowRunArtifactReadResultSchema = z
  .object({
    /** base64 (not carrying data: After the disclosure; ≤ attachmentChunkMaxBytes. */
    dataBase64: z.string(),
    /**
     * The version contentType, take journal The recorded value ( driver According to the extension list,`opts.contentType`
     * can be covered) — that is UI dividing the renderer **accurately
     * matched** contract: unintentionally attachmentRead thus take
     * mediaType Limited to death image/video/pdf: The legal type of product is driver that one 17 Extension listing
     * `application/octet-stream`, The death will allow markdown and office The entire document cannot be read.
     */
    mediaType: z.string().min(1).max(128),
    /** The total number of bytes of this version (≤ ARTIFACT_CAPS.maxFileBytes = attachmentMaxBytes). */
    totalBytes: z.number().int().nonnegative().max(PROTOCOL_V4_LIMITS.attachmentMaxBytes),
    /** The next piece offset; This book is read to the end null. */
    nextOffset: z.number().int().positive().nullable(),
  })
  .strict()
  .superRefine((value, context) => {
    const decodedBytes = decodedBase64ByteLength(value.dataBase64);
    if (decodedBytes === null) {
      context.addIssue({ code: "custom", message: "invalid base64", path: ["dataBase64"] });
      return;
    }
    if (decodedBytes > PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes) {
      context.addIssue({
        code: "too_big",
        maximum: PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes,
        origin: "string",
        inclusive: true,
        message: "workflow artifact read chunk exceeds decoded byte limit",
        path: ["dataBase64"],
      });
    }
    if (value.nextOffset !== null && value.nextOffset > value.totalBytes) {
      context.addIssue({
        code: "custom",
        message: "nextOffset exceeds totalBytes",
        path: ["nextOffset"],
      });
    }
  });
export type V4ConversationWorkflowRunArtifactReadResult = z.infer<
  typeof v4ConversationWorkflowRunArtifactReadResultSchema
>;

/**
 * base64 The number of bytes of the string, illegal entry back null.
 *
 * and transport.ts Private property of the same name helper It is the same in writing, not to export that: that document does not export it,
 * while import it becomes a ring — transport.ts → snapshot.ts →
 * workflow-runs.ts → this module. 10 lines of purely calculation
 * Copying one is cheaper than opening a new public module for it — if
 * they move, both sides superRefine the test is red.
 */
function decodedBase64ByteLength(value: string): number | null {
  if (value.length === 0) return 0;
  if (value.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length / 4) * 3 - padding;
}
