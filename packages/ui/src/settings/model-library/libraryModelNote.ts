/** The Library row's note for a model that is not a chat model (embedding, image or ControlNet). */
import type { OrvletEngineModel } from "@orvlet/shared";

export function nonChatModelNote(
  model: Pick<OrvletEngineModel, "kind" | "readiness">,
  use: { readonly usedForEmbeddings: boolean; readonly usedForImages: boolean },
): string | undefined {
  switch (model.kind) {
    case "embedding":
      return use.usedForEmbeddings
        ? "Embedding model: the Orvlet Engine serves it for embeddings (search)."
        : "Embedding model (used for search, not chat).";
    case "image":
      return use.usedForImages
        ? `${model.readiness} The Orvlet Engine generates images with it (Images tab, GenerateImage tool).`
        : `${model.readiness} Choose Use for images to generate with it.`;
    case "image-control":
      return `${model.readiness} Use it from the Images tab or the GenerateImage tool with a control image.`;
    default:
      return model.readiness;
  }
}
