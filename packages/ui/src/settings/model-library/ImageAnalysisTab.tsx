import { useEffect, useRef, useState } from "react";
import { ImagePlusIcon, Loader2Icon } from "lucide-react";
import { orvletImageClassificationRequestSchema } from "@orvlet/shared/orvlet-engine-clip-classification";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { useImageClassification } from "./useImageClassification.js";

type ImageChoice = {
  name: string;
  mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  dataBase64: string;
};
const mediaTypes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export function ImageAnalysisTab({
  model,
  onOpenLibrary,
}: {
  model?: string;
  onOpenLibrary: () => void;
}) {
  const { providerSettingsService, fileService } = useServices();
  const platform = usePlatform();
  const classification = useImageClassification(providerSettingsService, model);
  const [image, setImage] = useState<ImageChoice | null>(null);
  const [labelsText, setLabelsText] = useState(
    "a photo of a cat\na photo of a dog\na photo of a bird",
  );
  const [picking, setPicking] = useState(false);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const picker = useRef<object | null>(null);
  const context = useRef({ model, fileService, platform });
  context.current = { model, fileService, platform };
  useEffect(
    () => () => {
      picker.current = null;
    },
    [],
  );
  async function chooseImage() {
    if (classification.busy || picker.current) return;
    const own = {},
      previous = context.current;
    const current = () =>
      picker.current === own &&
      context.current.model === previous.model &&
      context.current.fileService === previous.fileService &&
      context.current.platform === previous.platform;
    picker.current = own;
    setPicking(true);
    setSelectionError(null);
    try {
      if (!platform.selectFiles) throw new Error("Image picking is available in the desktop app.");
      const paths = await platform.selectFiles();
      if (!current() || paths.length === 0) return;
      if (paths.length !== 1) throw new Error("Choose one image at a time.");
      const preview = await fileService.readMediaPreview({ path: paths[0]!, maxBytes: 4 << 20 });
      if (!current()) return;
      if (!mediaTypes.has(preview.mediaType) || preview.totalBytes > 4 << 20)
        throw new Error("Choose a PNG, JPEG, GIF or WebP image of at most 4 MiB.");
      setImage({
        name: paths[0]!.split(/[\\/]/u).at(-1) ?? "Image",
        mimeType: preview.mediaType as ImageChoice["mimeType"],
        dataBase64: preview.dataBase64,
      });
      classification.clear();
    } catch (failure) {
      if (current())
        setSelectionError(
          failure instanceof Error ? failure.message : "The image could not be opened.",
        );
    } finally {
      if (picker.current === own) {
        picker.current = null;
        setPicking(false);
      }
    }
  }
  const labels = labelsText.split(/\r?\n/u);
  const input = {
    model: model ?? "",
    image: image
      ? { mimeType: image.mimeType, dataBase64: image.dataBase64 }
      : { mimeType: "image/png" as const, dataBase64: "" },
    labels,
  };
  const validation = orvletImageClassificationRequestSchema.safeParse({
    ...input,
    requestId: "00000000-0000-4000-8000-000000000001",
  });
  const locked = classification.busy || picking;
  const result = classification.result;
  return (
    <div className="min-w-0 space-y-4" data-testid="image-analysis-panel">
      <div className="space-y-1">
        <h3 className="text-ui-lg font-semibold text-foreground">Explore an image</h3>
        <p className="text-ui-sm text-foreground-subtle">
          Compare your descriptions with one image using a local CLIP model.
        </p>
      </div>
      <SettingsGroupCard>
        <div className="min-w-0 space-y-4 p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p
              className="min-w-0 break-all text-ui-sm text-foreground"
              data-testid="image-analysis-model"
            >
              {model ?? "Choose a CLIP model in the Library and use it for embeddings."}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={locked}
              onClick={onOpenLibrary}
            >
              Choose model…
            </Button>
          </div>
          <div className="grid min-w-0 gap-4 md:grid-cols-2">
            <div className="min-w-0 space-y-2">
              <Button
                type="button"
                variant="outline"
                disabled={locked}
                onClick={() => void chooseImage()}
              >
                <ImagePlusIcon aria-hidden="true" />
                {image ? "Change image…" : "Choose image…"}
              </Button>
              {image ? (
                <figure className="space-y-2">
                  <img
                    className="max-h-72 w-full rounded-lg border border-border object-contain"
                    src={`data:${image.mimeType};base64,${image.dataBase64}`}
                    alt={image.name}
                  />
                  <figcaption className="break-all text-ui-xs text-foreground-subtle">
                    {image.name}
                  </figcaption>
                </figure>
              ) : (
                <p className="text-ui-sm text-foreground-subtle">
                  PNG, JPEG, GIF or WebP, up to 4 MiB.
                </p>
              )}
            </div>
            <div className="min-w-0 space-y-2">
              <label
                htmlFor="image-analysis-labels"
                className="text-ui-sm font-medium text-foreground"
              >
                Descriptions to compare
              </label>
              <Textarea
                id="image-analysis-labels"
                aria-label="Descriptions to compare"
                rows={6}
                disabled={locked}
                value={labelsText}
                onChange={(event) => {
                  setLabelsText(event.target.value);
                  classification.clear();
                }}
              />
              <p className="text-ui-xs text-foreground-subtle">
                One complete description per line, from 2 to 64. Short descriptions work best.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            {classification.busy ? (
              <Button
                type="button"
                variant="outline"
                disabled={classification.phase === "stopping"}
                onClick={() => void classification.stop()}
              >
                {classification.phase === "stopping" ? "Stopping…" : "Stop"}
              </Button>
            ) : (
              <Button
                type="button"
                disabled={locked || !validation.success}
                onClick={() => void classification.classify(input)}
              >
                Classify image
              </Button>
            )}
            {classification.busy && (
              <Loader2Icon className="size-4 animate-spin" aria-label="Classifying image" />
            )}
            <p className="text-ui-xs text-foreground-subtle">The image stays on this Mac.</p>
          </div>
          {(selectionError || classification.error) && (
            <p role="alert" className="text-ui-sm text-destructive">
              {selectionError || classification.error}
            </p>
          )}
          {classification.note && (
            <p role="status" className="text-ui-sm text-foreground-subtle">
              {classification.note}
            </p>
          )}
          {!classification.busy && model && image && !validation.success && (
            <p className="text-ui-xs text-foreground-subtle">
              {validation.error.issues[0]?.message}
            </p>
          )}
        </div>
      </SettingsGroupCard>
      {result && (
        <SettingsGroupCard>
          <div className="min-w-0 space-y-3 p-4" data-testid="image-analysis-results">
            <h4 className="text-ui-sm font-semibold text-foreground">Closest descriptions</h4>
            <p className="text-ui-xs text-foreground-subtle">
              Scores compare only the descriptions above. Adding or changing descriptions changes
              these scores.
            </p>
            <ol className="space-y-3">
              {result.predictions.map((item) => (
                <li
                  key={item.index}
                  className="min-w-0 space-y-1"
                  data-testid="image-analysis-candidate"
                >
                  <div className="flex min-w-0 items-start justify-between gap-3 text-ui-sm">
                    <span className="min-w-0 break-words text-foreground">
                      {item.label}
                      {item.index === result.best_index ? (
                        <span className="ml-2 text-ui-xs text-foreground-subtle">Best match</span>
                      ) : null}
                    </span>
                    <span className="shrink-0 tabular-nums text-foreground">
                      {(item.probability * 100).toFixed(2)}%
                    </span>
                  </div>
                  <div
                    className="h-1.5 overflow-hidden rounded-full bg-muted"
                    role="progressbar"
                    aria-label={item.label}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={item.probability * 100}
                  >
                    <div
                      className="h-full rounded-full bg-primary"
                      style={{ width: `${item.probability * 100}%` }}
                    />
                  </div>
                </li>
              ))}
            </ol>
            <details className="text-ui-xs text-foreground-subtle">
              <summary className="cursor-pointer">Model details</summary>
              <p className="mt-2">
                {result.usage.prompt_tokens} text tokens · {(result.elapsedMs / 1000).toFixed(2)}{" "}
                seconds
              </p>
              {result.predictions.map((item) => (
                <p key={item.index} className="break-words">
                  {item.label}: logit {item.logit.toFixed(6)}
                </p>
              ))}
            </details>
          </div>
        </SettingsGroupCard>
      )}
    </div>
  );
}
