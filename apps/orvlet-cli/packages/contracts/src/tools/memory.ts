import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

// Memory tools and the memory provider protocol (specs/agent-memory.md). The tools work on the
// project's memory folder; the provider protocol is what a user-configured memory command speaks.

export const MEMORY_RECALL_TOOL_NAME = "MemoryRecall";
export const MEMORY_REFLECT_TOOL_NAME = "MemoryReflect";
export const MEMORY_RETAIN_TOOL_NAME = "MemoryRetain";
export const MEMORY_EDIT_TOOL_NAME = "MemoryEdit";

export const MEMORY_TOOL_NAMES = [
  MEMORY_RECALL_TOOL_NAME,
  MEMORY_REFLECT_TOOL_NAME,
  MEMORY_RETAIN_TOOL_NAME,
  MEMORY_EDIT_TOOL_NAME,
] as const;

export const MEMORY_RECALL_DEFAULT_LIMIT = 5;
export const MEMORY_RECALL_MAX_LIMIT = 20;
export const MEMORY_OPEN_MIN_CHARS = 200;
export const MEMORY_OPEN_MAX_CHARS = 16_000;
export const MEMORY_OPEN_DEFAULT_CHARS = 2_000;

const memoryTypeSchema = z.enum(["user", "feedback", "project", "reference", "decision"]);
const memoryLayerSchema = z.enum(["identity", "pinned", "episodic", "semantic"]);
const memoryNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .describe("The memory's name: its file name without .md (lowercase letters, digits and dashes).");
// Dated memories (specs/memory-review-corrections.md, "Time awareness"): a calendar date or an ISO
// date-time with Z or an offset. The store validates the calendar date.
const memoryEventBoundSchema = z
  .string()
  .trim()
  .regex(
    /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/u,
    "use YYYY-MM-DD or an ISO date-time with Z or an offset",
  );
const eventStartSchema = memoryEventBoundSchema.describe(
  "For a plan or event: when it starts, as an absolute date (YYYY-MM-DD) or ISO date-time with an offset. Never a relative word such as 'next week'.",
);
const eventEndSchema = memoryEventBoundSchema.describe("When the event ends (same forms); omit for a single day or moment.");
// Sensitive topics (row 1765, specs/memory-sensitive-topics.md): the writer declares what it sees.
const sensitiveCategoriesSchema = z
  .array(z.enum(["health", "religion", "politics", "sexuality", "ethnicity", "union", "criminal"]))
  .max(7)
  .describe(
    "Set this when the fact concerns the user's health, religion, politics, sexual orientation or gender identity, race, ethnicity or immigration status, union membership or criminal history. Memory skips such facts unless the user turned on Include sensitive topics; if the save is refused, do not retry.",
  );

export const MemoryRecallInputSchema = z
  .object({
    query: z
      .string()
      .trim()
      .max(500)
      .describe("Words to look for in saved memories. Empty lists the strongest memories."),
    limit: contractInteger()
      .min(1)
      .max(MEMORY_RECALL_MAX_LIMIT)
      .optional()
      .describe(`Maximum number of memories (default ${MEMORY_RECALL_DEFAULT_LIMIT}).`),
    type: memoryTypeSchema.optional().describe("Only memories of this type."),
    layer: memoryLayerSchema.optional().describe("Only memories of this layer."),
    mode: z
      .enum(["bodies", "paths"])
      .optional()
      .describe("bodies (default) returns full text; paths returns ranked file paths with titles and short matched-line snippets, no bodies."),
    when: z
      .string()
      .trim()
      .max(40)
      .optional()
      .describe('Only memories last updated on a relative day in the user\'s time zone: "today", "yesterday", "N days ago", "last monday" or "last week".'),
    open: memoryNameSchema
      .optional()
      .describe("Open one memory by name (a hit from paths mode). The query is ignored."),
    maxChars: contractInteger()
      .min(MEMORY_OPEN_MIN_CHARS)
      .max(MEMORY_OPEN_MAX_CHARS)
      .optional()
      .describe(`With open: characters of the body to return (default ${MEMORY_OPEN_DEFAULT_CHARS}).`),
  })
  .strict();
export type MemoryRecallInput = z.infer<typeof MemoryRecallInputSchema>;
export const MemoryRecallInputJsonSchema = lazyToolJsonSchema(MemoryRecallInputSchema);

export const MemoryReflectInputSchema = z
  .object({
    focus: z
      .enum(["all", "duplicates", "decayed", "conflicts", "layers"])
      .optional()
      .describe("What to review (default all)."),
  })
  .strict();
export type MemoryReflectInput = z.infer<typeof MemoryReflectInputSchema>;
export const MemoryReflectInputJsonSchema = lazyToolJsonSchema(MemoryReflectInputSchema);

export const MemoryRetainInputSchema = z
  .object({
    name: memoryNameSchema.optional().describe(
      "File name without .md for a new memory (lowercase words joined by dashes), or an existing memory's name to update it. Omit to derive it from the description.",
    ),
    description: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .describe("One line that says what the memory is about; used for recall and the MEMORY.md index."),
    content: z
      .string()
      .trim()
      .min(1)
      .max(16_000)
      .describe("The fact. For feedback and decisions, follow with **Why:** and **How to apply:** lines."),
    type: memoryTypeSchema
      .optional()
      .describe(
        "user (who the user is), feedback (how to work), project (goals and constraints), reference (external pointers), decision (an architectural decision, bug root cause or convention of this project).",
      ),
    layer: memoryLayerSchema
      .optional()
      .describe(
        "pinned: always in context. episodic: what happened in one session; fades unless recalled. semantic (default) and identity (default for user) do not fade.",
      ),
    salience: z.number().min(0).max(1).optional().describe("Importance from 0 to 1 (default 0.5)."),
    eventStart: eventStartSchema.optional(),
    eventEnd: eventEndSchema.optional(),
    supersedes: z
      .array(memoryNameSchema)
      .max(20)
      .optional()
      .describe(
        "Names of saved memories this one corrects (for example an old preference the user changed). They are archived as replaced; Undo brings them back.",
      ),
    sensitive: sensitiveCategoriesSchema.optional(),
  })
  .strict();
export type MemoryRetainInput = z.infer<typeof MemoryRetainInputSchema>;
export const MemoryRetainInputJsonSchema = lazyToolJsonSchema(MemoryRetainInputSchema);

export const MemoryEditInputSchema = z
  .object({
    action: z
      .enum(["update", "pin", "unpin", "set_layer", "set_salience", "forget", "restore", "consolidate", "delete", "exclude"])
      .describe(
        "update: change content/description/type/event dates. pin/unpin: keep in context or not. forget: move to the archive. restore: bring an archived memory back. consolidate: merge near-duplicates and archive faded episodic memories (see MemoryReflect). delete: delete permanently with every derived copy (asks the user; only when the user asks to delete). exclude: never remember a phrase (pass phrase; only when the user asks).",
      ),
    name: memoryNameSchema.optional().describe("The memory to change (not for consolidate or exclude)."),
    content: z.string().trim().min(1).max(16_000).optional(),
    description: z.string().trim().min(1).max(300).optional(),
    type: memoryTypeSchema.optional(),
    layer: memoryLayerSchema.optional().describe("For set_layer."),
    salience: z.number().min(0).max(1).optional().describe("For set_salience."),
    eventStart: eventStartSchema.optional().describe("For update: the event's start (YYYY-MM-DD or ISO date-time)."),
    eventEnd: eventEndSchema.optional(),
    phrase: z.string().trim().min(2).max(100).optional().describe("For exclude: the topic the user asked never to remember."),
    sensitive: sensitiveCategoriesSchema.optional(),
  })
  .strict();
export type MemoryEditInput = z.infer<typeof MemoryEditInputSchema>;
export const MemoryEditInputJsonSchema = lazyToolJsonSchema(MemoryEditInputSchema);

export const MemoryToolOutputSchema = z
  .object({
    status: z.enum(["success", "unavailable", "failed"]),
    text: z.string(),
    names: z.array(z.string()).optional(),
    providerWarning: z.string().optional(),
  })
  .strict();
export type MemoryToolOutput = z.infer<typeof MemoryToolOutputSchema>;
export const MemoryToolOutputJsonSchema = lazyToolJsonSchema(MemoryToolOutputSchema);

// Memory provider protocol (specs/agent-memory.md, "Providers").

export const MEMORY_PROVIDER_MAX_TIMEOUT_MS = 60_000;
export const MEMORY_PROVIDER_MAX_RECALLED = 20;
export const MEMORY_PROVIDER_MAX_BODY_CHARS = 16_000;

export const MemoryProviderConfigSchema = z
  .object({
    version: z.literal(1),
    type: z.literal("command"),
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/u, "use lowercase letters, digits and dashes"),
    command: z
      .string()
      .min(1)
      .refine((value) => value.startsWith("/"), "must be an absolute path"),
    args: z.array(z.string().max(1000)).max(20).optional(),
    timeoutMs: contractInteger().min(100).max(MEMORY_PROVIDER_MAX_TIMEOUT_MS).optional(),
  })
  .strict();
export type MemoryProviderConfig = z.infer<typeof MemoryProviderConfigSchema>;

export const MemoryProviderRecallResponseSchema = z.object({
  ok: z.literal(true),
  memories: z
    .array(
      z.object({
        name: z.string().min(1).max(200),
        description: z.string().max(1000).default(""),
        body: z.string().max(MEMORY_PROVIDER_MAX_BODY_CHARS),
        type: z.string().max(40).optional(),
        score: z.number().optional(),
      }),
    )
    .max(MEMORY_PROVIDER_MAX_RECALLED),
});

export const MemoryProviderAckResponseSchema = z.object({ ok: z.literal(true) });
export const MemoryProviderErrorResponseSchema = z.object({ ok: z.literal(false), error: z.string().max(2000) });
