import type { OrvletSessionFile, OrvletTaskMeta } from "@orvlet/shared";
import { orvletSessionFileSchema, orvletTaskMetaSchema, orvletTaskModeSchema } from "@orvlet/shared";

export type LegacyTaskSessionFile = Omit<OrvletSessionFile, "meta"> & {
  meta: Omit<OrvletTaskMeta, "mode"> & { mode?: OrvletTaskMeta["mode"] };
};

const legacyTaskSessionFileSchema = orvletSessionFileSchema.extend({
  // Claude Immigration will be removed on the cleaning path meta.mode.
  // legacy snapshot to read/Write still to scan other necessary fields, but no longer compulsory to replace the filtered fields to file.
  meta: orvletTaskMetaSchema.extend({
    mode: orvletTaskModeSchema.optional(),
  }),
});

export function parseLegacyTaskSessionFile(input: unknown): LegacyTaskSessionFile {
  return legacyTaskSessionFileSchema.parse(input);
}

export function safeParseLegacyTaskSessionFile(input: unknown) {
  return legacyTaskSessionFileSchema.safeParse(input);
}
