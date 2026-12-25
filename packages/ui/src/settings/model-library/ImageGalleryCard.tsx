/**
 * One gallery image of the Images panel (specs/orvlet-engine-images.md, "Images panel"): preview,
 * settings summary, Edit…, Save…, Copy and Show in Finder, all through Main.
 */
import { useEffect, useMemo, useState } from "react";
import { CopyIcon, DownloadIcon, FolderOpenIcon, Loader2Icon, PencilIcon } from "lucide-react";
import { describeImageTransparency, pngAlphaInfo, type EngineImageActionResult, type EngineImageEntry } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { MediaCredentialsBar, base64ToBytes } from "@/components/MediaCredentialsBar.js";
import { TRANSPARENCY_CHECKERBOARD_CLASS } from "@/components/transparencyCheckerboard.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { measureSeeThrough } from "./imageAlphaMeasure.js";
import { formatImageDate } from "./imagesPanelShared.js";

export function GalleryCard({ image, onEdit }: { image: EngineImageEntry; onEdit?: () => void }) {
  const platform = usePlatform();
  const [source, setSource] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    let disposed = false;
    void platform.readEngineImage?.(image.id).then((result) => {
      if (disposed) return;
      if (result.ok) setSource(result.dataUrl);
      else setStatus(result.message);
    });
    return () => {
      disposed = true;
    };
  }, [platform, image.id]);

  const act = async (label: string, action: ((id: string) => Promise<EngineImageActionResult>) | undefined) => {
    if (!action) return;
    const result = await action(image.id);
    if (result.ok) {
      // Content Credentials outcome of the copy (specs/media-content-credentials.md); "none" stays quiet.
      const credentials = result.credentials && result.credentials.outcome !== "none" ? result.credentials.detail : "";
      if (label === "save") setStatus(`Saved to ${result.path ?? "the chosen folder"}.${credentials ? ` ${credentials}` : ""}`);
      else if (label === "copy") setStatus(credentials || "Copied.");
      else setStatus(null);
    } else if (!result.cancelled) setStatus(result.message ?? "That did not work.");
  };

  const pngBytes = useMemo(() => {
    if (!source?.startsWith("data:image/png;base64,")) return undefined;
    // Credentials are optional: a malformed payload hides the bar instead of breaking the card.
    try {
      return base64ToBytes(source.slice("data:image/png;base64,".length));
    } catch {
      return undefined;
    }
  }, [source]);

  const credentialBytes = pngBytes;
  // Row 2652: a PNG whose header can carry see-through pixels sits on a checkerboard, and Save…
  // copies the file byte for byte, so the alpha channel is kept on export.
  const alphaInfo = useMemo(() => (pngBytes ? pngAlphaInfo(pngBytes) : undefined), [pngBytes]);
  const [seeThrough, setSeeThrough] = useState<number | undefined>(undefined);
  useEffect(() => {
    setSeeThrough(undefined);
    if (!source || !alphaInfo?.canBeTransparent) return;
    let disposed = false;
    void measureSeeThrough(source).then((share) => {
      if (!disposed) setSeeThrough(share);
    });
    return () => {
      disposed = true;
    };
  }, [source, alphaInfo?.canBeTransparent]);
  const transparency = describeImageTransparency(alphaInfo, seeThrough);

  const details = [
    image.width && image.height ? `${image.width}×${image.height}` : undefined,
    image.steps ? `${image.steps} steps` : undefined,
    image.seed !== undefined ? `seed ${image.seed}` : undefined,
    image.control ? `${image.control.type} ControlNet` : undefined,
  ].filter(Boolean);

  return (
    <figure className="overflow-hidden rounded-lg border border-border bg-background" data-testid="images-gallery-card" data-image-id={image.id}>
      <div
        className={`flex aspect-square items-center justify-center ${alphaInfo?.canBeTransparent ? TRANSPARENCY_CHECKERBOARD_CLASS : "bg-muted/40"}`}
        data-testid="images-gallery-backdrop"
        data-transparent={alphaInfo?.canBeTransparent ? "true" : "false"}
      >
        {source ? (
          <img src={source} alt={image.prompt ?? "Generated image"} className="h-full w-full object-contain" />
        ) : (
          <Loader2Icon className="size-4 animate-spin text-foreground-subtle" aria-hidden="true" />
        )}
      </div>
      <figcaption className="space-y-1 px-2 py-2">
        {image.prompt ? (
          <p className="line-clamp-2 text-ui-xs text-foreground" title={image.prompt}>
            {image.prompt}
          </p>
        ) : null}
        <p className="text-ui-xs text-foreground-subtle">
          {[formatImageDate(image.createdAt), ...details].join(" · ")}
        </p>
        {transparency ? (
          <p className="text-ui-xs text-foreground-subtle" data-testid="images-gallery-transparency" title="Save… keeps the alpha channel: the PNG file is copied unchanged.">
            {transparency}. Save… keeps it.
          </p>
        ) : null}
        <div className="flex items-center gap-1">
          {onEdit ? (
            <Button type="button" size="sm" variant="ghost" title="Edit…" aria-label="Edit image" data-testid="images-gallery-edit" onClick={onEdit}>
              <PencilIcon aria-hidden="true" />
            </Button>
          ) : null}
          <Button type="button" size="sm" variant="ghost" title="Save…" aria-label="Save image" onClick={() => void act("save", platform.saveEngineImage)}>
            <DownloadIcon aria-hidden="true" />
          </Button>
          <Button type="button" size="sm" variant="ghost" title="Copy" aria-label="Copy image" onClick={() => void act("copy", platform.copyEngineImage)}>
            <CopyIcon aria-hidden="true" />
          </Button>
          <Button type="button" size="sm" variant="ghost" title="Show in Finder" aria-label="Show image in Finder" onClick={() => void act("reveal", platform.revealEngineImage)}>
            <FolderOpenIcon aria-hidden="true" />
          </Button>
        </div>
        {status ? <p className="text-ui-xs text-foreground-subtle" data-testid="images-gallery-status">{status}</p> : null}
        {credentialBytes ? <MediaCredentialsBar bytes={credentialBytes} compact /> : null}
      </figcaption>
    </figure>
  );
}
