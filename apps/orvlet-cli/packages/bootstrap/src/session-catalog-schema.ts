// Runtime request boundary for the command-line and SDK session catalog (specs/sdk-host-control.md).
import { SESSION_TASK_TYPES } from "@orvlet/contracts";
import { z } from "zod";

export const SESSION_TAG_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}._:/-]{0,63}$/u;
export const SESSION_TAG_MAX_COUNT = 32;
const MAX_PAGE = 500;
export const SESSION_ID = /^sess_[A-Za-z0-9_-]{1,200}$/u;

const sessionId = z.string().regex(SESSION_ID);
const source = z.enum(SESSION_TASK_TYPES);

/** Requests of the catalog, validated at runtime: they arrive as JSON from another process. */
export const catalogRequestSchema = z.discriminatedUnion("op", [
  z
    .object({
      op: z.literal("list"),
      /** A folder (absolute); absent lists every folder. */
      directory: z.string().min(1).max(4096).optional(),
      /** Session kinds (`interactive`, `fork`, `subagent_child`, ...); default is every root kind. */
      source: z.array(source).max(SESSION_TASK_TYPES.length).optional(),
      tag: z.string().regex(SESSION_TAG_PATTERN).optional(),
      includeArchived: z.boolean().optional(),
      limit: z.number().int().min(1).max(MAX_PAGE).default(50),
      /** The `nextCursor` of the previous page. */
      cursor: z.string().min(1).max(512).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal("get"),
      sessionId,
      /** Include model-only and synthetic messages (reminders, queue notices, subagent notices). */
      includeSystemMessages: z.boolean().default(false),
    })
    .strict(),
  z.object({ op: z.literal("subagents"), sessionId }).strict(),
  z
    .object({ op: z.literal("rename"), sessionId, title: z.string().trim().min(1).max(200) })
    .strict(),
  z
    .object({
      op: z.literal("tag"),
      sessionId,
      mode: z.enum(["set", "add", "remove"]).default("set"),
      tags: z.array(z.string().regex(SESSION_TAG_PATTERN)).max(SESSION_TAG_MAX_COUNT),
    })
    .strict(),
  z
    .object({
      op: z.literal("fork"),
      sessionId,
      /** Keep messages through this one; absent copies the whole session. */
      atMessageId: z.string().min(1).max(512).optional(),
      title: z.string().trim().min(1).max(200).optional(),
    })
    .strict(),
  z.object({ op: z.literal("delete"), sessionId }).strict(),
]);
export type CatalogRequest = z.infer<typeof catalogRequestSchema>;
