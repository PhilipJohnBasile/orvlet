import { z } from "zod";

const count = z.number().int().nonnegative();
export const orvletEngineSlotNameSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u);

export const orvletEngineCacheActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["listSlots", "graphs", "wipe"]), generation: count }).strict(),
  z.object({ action: z.enum(["saveSlot", "restoreSlot", "eraseSlot"]), name: orvletEngineSlotNameSchema, generation: count }).strict(),
]);
export type OrvletEngineCacheAction = z.infer<typeof orvletEngineCacheActionSchema>;

const slot = z.object({
  name: orvletEngineSlotNameSchema, bytes: count, tokens: count,
  model: z.string().max(2048).nullish(), createdAt: z.number().finite().nullish(),
});

export const orvletEngineCacheResultSchema = z.discriminatedUnion("object", [
  z.object({ object: z.literal("list"), data: z.array(slot).max(16) }),
  slot.extend({ object: z.literal("orvlet.cache_slot") }),
  z.object({ object: z.literal("orvlet.cache_slot_restore"), name: orvletEngineSlotNameSchema, tokens: count }),
  z.object({ object: z.literal("orvlet.cache_slot_erase"), name: orvletEngineSlotNameSchema, erased: z.literal(true) }),
  z.object({
    object: z.literal("orvlet.cache_wipe"),
    memory: z.object({
      zeroed_bytes: count, kept_entries_dropped: count, overwritten: z.boolean(),
      skipped_shared: count, skipped_noncontiguous: count, skipped_in_use: count, gguf_not_zeroed: count,
    }),
    disk: z.object({ files: count, bytes: count, verified_zero: count, failed: count, shared: count, overwritten_and_verified: z.boolean() }),
  }),
  z.object({
    object: z.literal("orvlet.compiled_graph_cache"),
    enabled: z.boolean(), reserved_bytes: count, pending_reservations: count,
    counters: z.object({ hits: count, qualified: count, rejected: count, fallbacks: count, evictions: count }),
    entries: z.array(z.object({
      graph: z.string().max(256), model: z.string().max(2048), state: z.string().max(64), hits: count,
    })).max(4096),
  }),
]);
export type OrvletEngineCacheResult = z.infer<typeof orvletEngineCacheResultSchema>;
