// Why attached images will not reach the chosen model (specs/provider-neutral-models.md, "Images a model rejects", row 2587): the
// composer says so before sending instead of leaving the user to find out from the answer.
import type { ModelSelectionView } from "@orvlet/services";

/** The sentence for the composer, or null when there is no image or the model's image input is not known to be off. */
export function composerImageNotice(input: {
  attachments: readonly { mimeType: string }[];
  provider: string | null | undefined;
  model: string | null | undefined;
  view: ModelSelectionView | null | undefined;
}): string | null {
  const images = input.attachments.filter((attachment) => attachment.mimeType.startsWith("image/")).length;
  if (images === 0 || !input.provider || !input.model || !input.view) return null;
  const entry = input.view.providers
    .find((candidate) => String(candidate.providerId) === input.provider)
    ?.models.find((candidate) => String(candidate.modelId) === input.model);
  // Only a model whose settings say it takes no images; an unknown model is not accused.
  if (!entry || entry.config.properties?.inputFormat?.supportsImage !== false) return null;
  const subject = images === 1 ? "The attached image" : `The ${images} attached images`;
  return `${input.model} does not accept images. ${subject} will not be seen by it: a local vision model describes ${images === 1 ? "it" : "them"} when one is set up, otherwise the model is told ${images === 1 ? "it was" : "they were"} not read. Choose an image-capable model to send ${images === 1 ? "it" : "them"} directly.`;
}
