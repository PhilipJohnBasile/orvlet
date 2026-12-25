/**
 * The ControlNet condition of an engine image request (specs/orvlet-engine-controlnet-row1282-v153.md):
 * validated against the shared schemas and turned into the `/v1/images/generations` `control` body.
 */
import {
  engineImageControlModelSchema,
  engineImageControlScaleSchema,
  engineImageControlTypeSchema,
} from "@orvlet/shared/engine-images";
import type { OrvletEngineImageRequest } from "./orvletEngineMediaTypes.js";

/** The wire `control` object, `undefined` without a condition, or "invalid" (also when combined with an edit). */
export function engineImageControlBody(
  control: OrvletEngineImageRequest["control"],
  editing: boolean,
): { image: string; type: string; model?: string; scale?: number } | undefined | "invalid" {
  if (!control) return undefined;
  if (
    !control.png ||
    editing ||
    !engineImageControlTypeSchema.safeParse(control.type).success ||
    !engineImageControlModelSchema.optional().safeParse(control.model).success ||
    !engineImageControlScaleSchema.optional().safeParse(control.scale).success
  )
    return "invalid";
  return {
    image: control.png,
    type: control.type,
    ...(control.model !== undefined ? { model: control.model } : {}),
    ...(control.scale !== undefined ? { scale: control.scale } : {}),
  };
}
