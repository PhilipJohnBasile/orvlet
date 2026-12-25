/**
 * Image families the Library names before the Orvlet Engine can run them (row 2654;
 * specs/orvlet-engine-images.md, "Kandinsky 6 and SANA-WM listing"). Pure. A family is listed even
 * when no checkpoint is on this Mac; a checkpoint placed in the Library is recognised from the
 * pipeline class the engine reported for it (or its Hub repository), sized from its files and given
 * a fit verdict for this Mac. It is `runnable` only when the engine itself reports an image model of
 * that family (`imageOptions.family`): Orvlet never claims a test image can be made from a checkpoint
 * the engine has no pipeline for.
 */
import { ORVLET_ENGINE_OVERHEAD_BYTES, estimateModelFit, type ModelFitEstimate } from "./local-model-fit.js";

export interface PlannedImageFamily {
  /** Equals `imageOptions.family` once the engine implements it. */
  id: string;
  name: string;
  /** Diffusers `_class_name` patterns that identify a checkpoint of this family. */
  pipelineClass: RegExp;
  /** Hub repository patterns (the folder's own provenance, never used to enable a feature). */
  repository: RegExp;
}

export const PLANNED_IMAGE_FAMILIES: readonly PlannedImageFamily[] = [
  { id: "kandinsky-6", name: "Kandinsky 6", pipelineClass: /^Kandinsky-?6/iu, repository: /kandinsky-?6/iu },
  { id: "sana-wm", name: "SANA-WM", pipelineClass: /^Sana-?WM/iu, repository: /sana-?wm/iu },
];

/** The slice of a catalog entry this module reads. */
export interface PlannedFamilyModel {
  id: string;
  name: string;
  kind: string;
  sizeBytes: number;
  readiness: string;
  repository?: string | null | undefined;
  imageOptions?: { family?: string | undefined } | null | undefined;
}

/** The pipeline class an unsupported diffusers folder reported, from the engine's own readiness sentence. */
export function unsupportedPipelineClass(readiness: string): string | undefined {
  return /^(\S+) is not an image pipeline the Orvlet Engine implements/u.exec(readiness)?.[1];
}

export interface PlannedFamilyRow {
  family: PlannedImageFamily;
  state: "not-on-this-mac" | "placed";
  model?: PlannedFamilyModel;
  fit?: ModelFitEstimate;
  /** The engine reports this checkpoint as an image model of the family, so a test image can be made. */
  runnable: boolean;
  /** One sentence for the row. */
  summary: string;
  /** Why the test image cannot be made, or undefined when it can. */
  testImageBlocker?: string;
}

function matches(family: PlannedImageFamily, model: PlannedFamilyModel): boolean {
  if (model.imageOptions?.family === family.id) return true;
  const pipeline = unsupportedPipelineClass(model.readiness);
  if (pipeline && family.pipelineClass.test(pipeline)) return true;
  return model.kind !== "chat" && model.kind !== "embedding" && Boolean(model.repository && family.repository.test(model.repository));
}

/** One row per planned family, in order, with the largest matching checkpoint if several are placed. */
export function listPlannedImageFamilies(models: readonly PlannedFamilyModel[], totalMemoryBytes: number | undefined): PlannedFamilyRow[] {
  return PLANNED_IMAGE_FAMILIES.map((family): PlannedFamilyRow => {
    const found = models.filter((model) => matches(family, model)).sort((a, b) => b.sizeBytes - a.sizeBytes)[0];
    if (!found) {
      return {
        family,
        state: "not-on-this-mac",
        runnable: false,
        summary: `${family.name}: no checkpoint in the Library. Place a diffusers folder in the models folder or a Library folder to see whether it fits this Mac.`,
        testImageBlocker: "No checkpoint is placed in the Library.",
      };
    }
    const fit = estimateModelFit({
      weightsBytes: found.sizeBytes,
      overheadBytes: ORVLET_ENGINE_OVERHEAD_BYTES,
      ...(totalMemoryBytes !== undefined ? { totalMemoryBytes } : {}),
    });
    const runnable = found.kind === "image" && found.imageOptions?.family === family.id;
    return {
      family,
      state: "placed",
      model: found,
      fit,
      runnable,
      summary: runnable
        ? `${family.name}: ${found.name} is ready; the Images panel can make a test image with it.`
        : `${family.name}: ${found.name} is on this Mac, but the Orvlet Engine has no ${family.name} pipeline yet, so it is listed and sized but cannot make images.`,
      ...(runnable ? {} : { testImageBlocker: `The Orvlet Engine has no ${family.name} pipeline; ${found.readiness}` }),
    };
  });
}
