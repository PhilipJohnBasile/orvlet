/**
 * Task evidence for Model library → Browse → Compatibility ranking (specs/model-library-multi-hub.md,
 * "Compatibility ranking", check 1) and the check types the ranking shares. Pure: no I/O, no fetch,
 * no vendor list. A pipeline tag is compatible only when it names the selected task, incompatible
 * only when it names a recognized task that cannot serve it, and unknown otherwise.
 */
import type { OrvletEngineModel, OrvletEngineSearchResult } from "@orvlet/shared";

export type CompatibilityVerdict = "compatible" | "incompatible" | "unknown";
export type CompatibilityCheckId = "task" | "format" | "memory" | "hardware" | "runtime";
export type CompatibilityTask = "text-generation" | "image-text-to-text" | "feature-extraction";

export interface CompatibilityCheck {
  readonly id: CompatibilityCheckId;
  readonly verdict: CompatibilityVerdict;
  readonly reason: string;
}

const TASK_LABEL: Readonly<Record<CompatibilityTask, string>> = {
  "text-generation": "text generation",
  "image-text-to-text": "image and text",
  "feature-extraction": "embeddings",
};

const TEXT_GENERATION_TAGS = ["text-generation", "text2text-generation", "conversational"];

/** Hub pipeline tags that are evidence for each task. */
const TASK_PIPELINE_TAGS: Readonly<Record<CompatibilityTask, readonly string[]>> = {
  "text-generation": TEXT_GENERATION_TAGS,
  "image-text-to-text": ["image-text-to-text"],
  "feature-extraction": ["feature-extraction", "sentence-similarity"],
};

const EMBEDDING_OR_RANKING_TAGS = ["feature-extraction", "sentence-similarity", "text-ranking"];
/** Image, video, audio and speech generation. */
const MEDIA_GENERATION_TAGS = [
  "text-to-image",
  "image-to-image",
  "unconditional-image-generation",
  "text-to-video",
  "image-to-video",
  "text-to-speech",
  "text-to-audio",
  "audio-to-audio",
];
/** Recognition, classification and fill-mask tasks, which do not generate text from a prompt. */
const NON_GENERATIVE_TAGS = [
  "automatic-speech-recognition",
  "audio-classification",
  "image-classification",
  "zero-shot-image-classification",
  "object-detection",
  "image-segmentation",
  "depth-estimation",
  "mask-generation",
  "video-classification",
  "text-classification",
  "token-classification",
  "zero-shot-classification",
  "fill-mask",
];

/**
 * Hub pipeline tags that name a task Orvlet recognizes as unable to serve the selected one. A tag
 * in neither this list nor TASK_PIPELINE_TAGS (for example image-text-to-text or any-to-any for
 * text generation, or a task name only one source uses) is unknown, never incompatible.
 */
const TASK_EXCLUDED_PIPELINE_TAGS: Readonly<Record<CompatibilityTask, readonly string[]>> = {
  "text-generation": [...EMBEDDING_OR_RANKING_TAGS, ...MEDIA_GENERATION_TAGS, ...NON_GENERATIVE_TAGS],
  "image-text-to-text": [
    "text-generation",
    "text2text-generation",
    ...EMBEDDING_OR_RANKING_TAGS,
    ...MEDIA_GENERATION_TAGS,
    ...NON_GENERATIVE_TAGS,
  ],
  "feature-extraction": [...TEXT_GENERATION_TAGS, "image-text-to-text", ...MEDIA_GENERATION_TAGS],
};

/** Engine capability that is evidence for each task on an entry the Engine could not assess. */
const TASK_CAPABILITY: Readonly<Record<CompatibilityTask, string>> = {
  "text-generation": "text",
  "image-text-to-text": "vision",
  "feature-extraction": "embedding",
};

/** One check with its verdict and plain-English reason. */
export const check = (id: CompatibilityCheckId, verdict: CompatibilityVerdict, reason: string): CompatibilityCheck => ({
  id,
  verdict,
  reason,
});

/** Task evidence for a Library entry: the Engine-assessed kind and capabilities. */
export function localTaskCheck(model: OrvletEngineModel, task: CompatibilityTask): CompatibilityCheck {
  const capabilities = model.capabilities ?? undefined;
  switch (model.kind) {
    case "chat":
      if (task === "feature-extraction") return check("task", "incompatible", "A chat model, not an embedding encoder.");
      if (task === "text-generation") return check("task", "compatible", "The Orvlet Engine assessed it as a chat model.");
      if (!capabilities) return check("task", "unknown", "A chat model whose vision support was not reported.");
      return capabilities.includes("vision")
        ? check("task", "compatible", "A chat model the Orvlet Engine loads with image input.")
        : check("task", "incompatible", "A chat model without image input.");
    case "embedding":
      return task === "feature-extraction"
        ? check("task", "compatible", "The Orvlet Engine assessed it as a sentence encoder.")
        : check("task", "incompatible", `A sentence encoder, not a ${TASK_LABEL[task]} model.`);
    case "image":
      return check("task", "incompatible", `An image generation pipeline, not a ${TASK_LABEL[task]} model.`);
    default:
      return capabilities?.includes(TASK_CAPABILITY[task])
        ? check("task", "compatible", `Its local metadata reports the ${TASK_CAPABILITY[task]} capability.`)
        : check("task", "unknown", "Its local metadata does not show which task it performs.");
  }
}

/** Task evidence for a search result: its pipeline tag, or its tags when it has none. */
export function searchTaskCheck(result: OrvletEngineSearchResult, task: CompatibilityTask): CompatibilityCheck {
  const accepted = TASK_PIPELINE_TAGS[task];
  const pipelineTag = result.pipelineTag?.trim().toLowerCase();
  if (pipelineTag) {
    if (accepted.includes(pipelineTag)) return check("task", "compatible", `The source lists its task as ${pipelineTag}.`);
    return TASK_EXCLUDED_PIPELINE_TAGS[task].includes(pipelineTag)
      ? check("task", "incompatible", `The source lists its task as ${pipelineTag}, not ${TASK_LABEL[task]}.`)
      : check("task", "unknown", `The source lists its task as ${pipelineTag}, which Orvlet does not map to ${TASK_LABEL[task]}.`);
  }
  const tag = result.tags.map((value) => value.trim().toLowerCase()).find((value) => accepted.includes(value));
  return tag
    ? check("task", "compatible", `The source tags it ${tag}.`)
    : check("task", "unknown", "The source did not report its task.");
}
