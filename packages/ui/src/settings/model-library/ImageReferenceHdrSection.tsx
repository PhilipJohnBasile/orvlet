// HDR output and reference images of the Images panel (row 2691, specs/hdr-image-conversion.md):
// a 16-bit PQ copy of the generated PNG and up to four reference images whose latents the engine
// blends into the starting latent. Presentational: Main owns the bytes; the panel owns the choices.
import { useState } from "react";
import { Input } from "@/components/ui/input.js";
import { Button } from "@/components/ui/button.js";
import { XIcon } from "lucide-react";

export interface ImageReferenceChoice {
  imageId: string;
  name: string;
  width: number;
  height: number;
  dataUrl: string;
  weight: string;
}

/** The two choices a generation carries: an HDR peak, and weighted references. */
export function useImageOutputChoices() {
  const [hdr, setHdr] = useState(false);
  const [hdrPeak, setHdrPeak] = useState("1000");
  const [references, setReferences] = useState<readonly ImageReferenceChoice[]>([]);
  /** Chooses reference images in the platform picker (row 2691); replaces the current list. */
  const choose = async (options: {
    platform: { pickEngineImageReferences?: () => Promise<{ ok: true; references: Array<Omit<ImageReferenceChoice, "weight">> } | { ok: false; message: string; cancelled?: boolean }> };
    pickingRef: { current: boolean };
    runningRef: { current: string | null };
    mounted: { current: boolean };
    setPicking: (value: boolean) => void;
    setError: (message: string | null) => void;
  }): Promise<void> => {
    const { platform, pickingRef, runningRef, mounted, setPicking, setError } = options;
    if (!platform.pickEngineImageReferences || pickingRef.current || runningRef.current) return;
    pickingRef.current = true;
    setPicking(true);
    try {
      const result = await platform.pickEngineImageReferences();
      if (!mounted.current) return;
      if (result.ok) {
        setReferences(result.references.map((reference) => ({ ...reference, weight: "1" })));
        setError(null);
      } else if (!result.cancelled) setError(result.message);
    } catch (pickerError) {
      if (mounted.current) setError(pickerError instanceof Error ? pickerError.message : "Could not choose reference images.");
    } finally {
      pickingRef.current = false;
      if (mounted.current) setPicking(false);
    }
  };
  /** The request fields, or the sentence that blocks sending. */
  const requestChoices = (): { ok: true; hdr?: { peakNits: number }; references?: Array<{ imageId: string; weight: number }> } | { ok: false; message: string } => {
    const peakNits = hdr ? Number(hdrPeak) : undefined;
    if (hdr && (!Number.isInteger(peakNits) || (peakNits as number) < 203 || (peakNits as number) > 4000)) {
      return { ok: false, message: "The HDR peak must be a whole number of nits from 203 to 4000." };
    }
    const choices = references.map((reference) => {
      const weight = Number(reference.weight);
      return { imageId: reference.imageId, weight: Number.isFinite(weight) ? Math.min(2, Math.max(0, weight)) : 1 };
    });
    return {
      ok: true,
      ...(hdr ? { hdr: { peakNits: peakNits as number } } : {}),
      ...(choices.length ? { references: choices } : {}),
    };
  };
  /** Adds a gallery image as a reference (row 2691); previews come from Main's read, bytes stay there. */
  const addGallery = async (
    id: string,
    options: {
      platform: { readEngineImage?: (id: string) => Promise<{ ok: true; dataUrl: string } | { ok: false; message: string }> };
      images: ReadonlyArray<{ id: string; width?: number | undefined; height?: number | undefined }>;
      setError: (message: string | null) => void;
    },
  ): Promise<void> => {
    if (!options.platform.readEngineImage || references.some((reference) => reference.imageId === id) || references.length >= 4) return;
    const read = await options.platform.readEngineImage(id);
    if (!read.ok) return options.setError(read.message);
    const size = options.images.find((image) => image.id === id);
    setReferences((current) => [...current, {
      imageId: id, name: id, width: size?.width ?? 0, height: size?.height ?? 0, dataUrl: read.dataUrl, weight: "1",
    }]);
  };
  const setWeight = (index: number, weight: string) =>
    setReferences((current) => current.map((entry, position) => (position === index ? { ...entry, weight } : entry)));
  const removeAt = (index: number) => setReferences((current) => current.filter((_entry, position) => position !== index));
  return { hdr, setHdr, hdrPeak, setHdrPeak, references, setReferences, requestChoices, choose, addGallery, setWeight, removeAt };
}

export function ImageReferenceHdrSection({
  hdr,
  hdrPeak,
  onHdrChange,
  onHdrPeakChange,
  references,
  onChoose,
  onAddGallery,
  gallery,
  onWeightChange,
  onRemove,
  disabled,
  picking,
  editingOffered,
  familyName,
  canPick,
}: {
  hdr: boolean;
  hdrPeak: string;
  onHdrChange: (value: boolean) => void;
  onHdrPeakChange: (value: string) => void;
  references: readonly ImageReferenceChoice[];
  onChoose: () => void;
  onAddGallery: (id: string) => void;
  gallery: readonly { id: string; dataUrl?: string | undefined }[];
  onWeightChange: (index: number, weight: string) => void;
  onRemove: (index: number) => void;
  disabled: boolean;
  picking: boolean;
  editingOffered: boolean;
  familyName?: string | undefined;
  canPick: boolean;
}) {
  return (
    <div className="space-y-2 border-t border-border pt-3" data-testid="images-hdr-references">
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
          <input type="checkbox" className="size-4 accent-primary" checked={hdr} disabled={disabled}
            data-testid="images-hdr" onChange={(event) => onHdrChange(event.target.checked)} />
          HDR output (16-bit BT.2020 PQ)
        </label>
        <label className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
          Peak nits
          <Input value={hdrPeak} onChange={(event) => onHdrPeakChange(event.target.value)} disabled={disabled || !hdr}
            inputMode="numeric" aria-label="HDR peak nits" data-testid="images-hdr-peak" className="w-24" />
        </label>
      </div>
      <p className="text-ui-xs text-foreground-subtle">
        Converts the generated PNG on this Mac; the gallery keeps the HDR file, and the run metadata records the peak.
      </p>
      {editingOffered ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant="outline" disabled={disabled || picking || !canPick}
              data-testid="images-references" onClick={onChoose}>
              {references.length ? "Change reference images" : "Choose reference images"}
            </Button>
            <p className="text-ui-xs text-foreground-subtle">
              Up to four. Their image latents are blended into the starting latent at the chosen strength; this is not identity-preserving conditioning.
            </p>
          </div>
          {gallery.length ? (
            <div className="flex flex-wrap items-center gap-2" data-testid="images-reference-gallery">
              <span className="text-ui-xs text-foreground-subtle">Add from the gallery:</span>
              {gallery.slice(0, 8).map((image) => (
                <button key={image.id} type="button" disabled={disabled} title={image.id}
                  data-testid={`images-reference-add-${image.id}`}
                  className="rounded border border-border p-0.5 disabled:opacity-50"
                  onClick={() => onAddGallery(image.id)}>
                  {image.dataUrl ? <img src={image.dataUrl} alt="" className="size-8 rounded object-cover" /> : <span className="block px-1 text-ui-xs text-foreground-subtle">{image.id.slice(6, 14)}</span>}
                </button>
              ))}
            </div>
          ) : null}
          {references.length ? (
            <ul className="flex flex-wrap gap-2" data-testid="images-reference-list">
              {references.map((reference, index) => (
                <li key={reference.imageId} className="flex items-center gap-2 rounded-md border border-border p-1">
                  <img src={reference.dataUrl} alt="" className="size-10 rounded object-cover" />
                  <span className="text-ui-xs text-foreground-subtle">{reference.name}</span>
                  <Input value={reference.weight} inputMode="decimal" aria-label={`Reference ${index + 1} weight`}
                    className="h-7 w-16" disabled={disabled} onChange={(event) => onWeightChange(index, event.target.value)} />
                  <Button type="button" size="sm" variant="ghost" disabled={disabled}
                    data-testid={`images-reference-remove-${index}`} aria-label={`Remove ${reference.name}`}
                    onClick={() => onRemove(index)}>
                    <XIcon aria-hidden="true" />
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : (
        <p className="text-ui-xs text-foreground-subtle">
          Reference images need a model whose VAE can encode images (Stable Diffusion 1.x/2.x); {familyName ?? "this model"} takes text only.
        </p>
      )}
    </div>
  );
}
