import { z } from "zod";

/** Requests of the model family health board (row 2918); the aggregation itself is `family-health-board.ts`. */
export const familyHealthRequestSchemas = [
  z.strictObject({ op: z.literal("familyHealthBoard") }),
  /** Copies JSON files the person chose into the board's feed folder, each after it was recognised and validated. */
  z.strictObject({ op: z.literal("importFamilyHealthFiles"), paths: z.array(z.string().min(1).max(4096).startsWith("/")).min(1).max(40) }),
] as const;
