/**
 * Model library → Images (specs/orvlet-engine-images.md, "Images panel"): generate with the image
 * model chosen in the Library, and the gallery of the Orvlet Engine's images folder with Edit… (the
 * mask and outpaint canvas), Save…, Copy and Show in Finder. Everything goes through Main; the engine's token never reaches here.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2Icon, SparklesIcon, XIcon } from "lucide-react";
import {
  buildCaptionPrompt,
  engineImageCountChoices,
  isEmptyCaptionValue,
  type CaptionProblem,
  engineImageLoRAsSchema,
  type EngineImageEntry,
  type EngineImageOptions,
  type EngineImageProgress,
  type OrvletEngineModel,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Progress } from "@/components/ui/progress.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { ImageCanvasEditor } from "./ImageCanvasEditor.js";
import { ImagePlannedFamilies } from "./ImagePlannedFamilies.js";
import { ImagePromptInput } from "./ImagePromptInput.js";
import { ImageReferenceHdrSection, useImageOutputChoices } from "./ImageReferenceHdrSection.js";
import { ImageControlSection, NO_IMAGE_CONTROL, type ImageControlChoice } from "./ImageControlSection.js";
import {
  DEFAULT_IMAGE_COMPUTE_PRECISION,
  ImageComputePrecisionControl,
  type ImageComputePrecisionChoice,
} from "./ImageComputePrecisionControl.js";
import { ImageGallerySection } from "./ImageGallerySection.js";
import { ImageLoRAList } from "./ImageLoRAList.js";
import { PromptEnhanceControl } from "./PromptEnhanceControl.js";
import { ImageCountField, ImageOptionsNote, ImageOptionUnavailable } from "./ImageModelOptionControls.js";
import {
  imageProgressLabel,
  imageResultNote,
  imageSizeChoicesFor,
  imageProgressPercent,
  parseGuidance,
  parseControlScale,
  parseLoRAScale,
  parseSeed,
  parseSteps,
} from "./imagesPanelShared.js";

/** Gallery cards shown before "Show more". */
const GALLERY_PAGE = 24;

export function ImagesTab({
  imageModel,
  imageOptions,
  controlModels = [],
  libraryModels = [],
  memoryTotalBytes,
  onUseModel,
  onOpenLibrary,
}: {
  imageModel?: string;
  /** What the chosen model accepts, from the engine's catalog; absent from older engines. */
  imageOptions?: EngineImageOptions;
  /** Local ControlNets in the Library (kind `image-control`). */
  controlModels?: readonly OrvletEngineModel[];
  /** Every Library model, for the image families listed with a fit verdict (row 2654). */
  libraryModels?: readonly OrvletEngineModel[];
  memoryTotalBytes?: number | undefined;
  /** Chooses a Library image model for images (the same setting as Use for images). */
  onUseModel?: (modelId: string) => void | Promise<void>;
  onOpenLibrary: () => void;
}) {
  const platform = usePlatform();
  const [prompt, setPrompt] = useState("");
  const [captionValue, setCaptionValue] = useState<unknown>({});
  const [captionProblems, setCaptionProblems] = useState<CaptionProblem[]>([]);
  const [captionText, setCaptionText] = useState(false);
  const [size, setSize] = useState<string>("auto");
  const [count, setCount] = useState("1");
  const [steps, setSteps] = useState("");
  const [seed, setSeed] = useState("");
  const [guidance, setGuidance] = useState("");
  const [loras, setLoRAs] = useState<{ path: string; scale: string }[]>([]);
  const [picking, setPicking] = useState(false);
  const [control, setControl] = useState<ImageControlChoice>(NO_IMAGE_CONTROL);
  const [computePrecision, setComputePrecision] = useState<ImageComputePrecisionChoice>(DEFAULT_IMAGE_COMPUTE_PRECISION);
  // Row 2691: HDR output and up to four reference images for conditioning.
  const outputChoices = useImageOutputChoices();
  const { hdr, hdrPeak, references } = outputChoices;
  const mounted = useRef(true);
  const pickingRef = useRef(false);
  const [running, setRunning] = useState<string | null>(null);
  const [progress, setProgress] = useState<EngineImageProgress | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [images, setImages] = useState<readonly EngineImageEntry[] | null>(null);
  const [shown, setShown] = useState(GALLERY_PAGE);
  const [editing, setEditing] = useState<EngineImageEntry | null>(null);
  const runningRef = useRef<string | null>(null);
  const available = Boolean(platform.generateEngineImage && platform.listEngineImages);
  // Only what the chosen model accepts is offered (row 1501, v295); a choice the model does not
  // accept (after the model changed) falls back to its default rather than being sent.
  const sizeChoices = imageSizeChoicesFor(imageOptions);
  const effectiveSize = sizeChoices.some((choice) => choice.value === size) ? size : "auto";
  const countChoices = engineImageCountChoices(imageOptions);
  const effectiveCount = countChoices.includes(Number(count)) ? Number(count) : 1;
  const guidanceOffered = !imageOptions || imageOptions.guidance;
  const editingOffered = !imageOptions || imageOptions.editing;
  const controlOffered = !imageOptions || imageOptions.control;
  // Row 2653: a model that reports a caption schema is driven from a form that builds the JSON.
  const structured = imageOptions?.structuredCaption;
  const captionForm = Boolean(structured) && !captionText;
  const hasPrompt = captionForm ? !isEmptyCaptionValue(captionValue) : Boolean(prompt.trim());

  const refreshGallery = useCallback(async () => {
    if (!platform.listEngineImages) return;
    const result = await platform.listEngineImages();
    if (result.ok) setImages(result.images);
    else {
      logger.warn("[ImagesPanel] Listing images failed", result.message);
      setImages((previous) => previous ?? []);
    }
  }, [platform]);

  useEffect(() => {
    void refreshGallery();
  }, [refreshGallery]);

  useEffect(() => {
    if (!platform.onEngineImageProgress) return;
    return platform.onEngineImageProgress((next) => {
      if (next.requestId === runningRef.current) setProgress(next);
    });
  }, [platform]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const chooseLoRAs = async () => {
    if (!platform.selectFiles || pickingRef.current || runningRef.current) return;
    pickingRef.current = true;
    setPicking(true);
    try {
      const paths = await platform.selectFiles();
      if (!mounted.current || paths.length === 0) return;
      const selected = paths.map((path) => ({ path, scale: 1 }));
      if (!engineImageLoRAsSchema.safeParse(selected).success) {
        setError("Choose up to four unique local .safetensors files.");
        return;
      }
      setLoRAs(selected.map((lora) => ({ path: lora.path, scale: "1" })));
      setError(null);
    } catch (pickerError) {
      if (mounted.current) setError(pickerError instanceof Error ? pickerError.message : "Could not choose image LoRAs.");
    } finally {
      pickingRef.current = false;
      if (mounted.current) setPicking(false);
    }
  };

  const chooseControlImage = async () => {
    if (!platform.pickEngineControlImage || pickingRef.current || runningRef.current) return;
    pickingRef.current = true;
    setPicking(true);
    try {
      const result = await platform.pickEngineControlImage();
      if (!mounted.current) return;
      if (result.ok) {
        setControl((previous) => ({ ...previous, image: result }));
        setError(null);
      } else if (!result.cancelled) setError(result.message);
    } catch (pickerError) {
      if (mounted.current) setError(pickerError instanceof Error ? pickerError.message : "Could not choose a control image.");
    } finally {
      pickingRef.current = false;
      if (mounted.current) setPicking(false);
    }
  };

  const generate = async () => {
    if (runningRef.current || pickingRef.current || !imageModel) return;
    const parsedGuidance = guidanceOffered ? parseGuidance(guidance) : { ok: true as const, value: undefined };
    if (!parsedGuidance.ok) return setError(parsedGuidance.message);
    const selected = [];
    for (const lora of loras) {
      const scale = parseLoRAScale(lora.scale);
      if (!scale.ok || scale.value === undefined) return setError(scale.ok ? "Enter an image LoRA scale." : scale.message);
      selected.push({ path: lora.path, scale: scale.value });
    }
    const activeControl = controlOffered ? control : NO_IMAGE_CONTROL;
    const parsedControlScale = parseControlScale(activeControl.scale);
    if (!parsedControlScale.ok) return setError(parsedControlScale.message);
    const parsedSteps = parseSteps(steps, imageOptions?.maxSteps);
    const parsedSeed = parseSeed(seed);
    if (!parsedSteps.ok) return setError(parsedSteps.message);
    if (!parsedSeed.ok) return setError(parsedSeed.message);
    const output = outputChoices.requestChoices();
    if (!output.ok) return setError(output.message);
    if (!hasPrompt || !platform.generateEngineImage) return;
    let promptText = prompt.trim();
    if (captionForm && structured) {
      const built = buildCaptionPrompt(structured, captionValue);
      if (!built.ok) {
        setCaptionProblems(built.problems);
        return setError(`The caption does not fit ${imageOptions?.familyName ?? "this model"}'s schema: ${built.problems.map((problem) => problem.message).join(" ")}`);
      }
      setCaptionProblems([]);
      promptText = built.prompt;
    }
    const requestId = crypto.randomUUID();
    runningRef.current = requestId;
    setRunning(requestId);
    setProgress(undefined);
    setError(null);
    setNote(null);
    try {
      const result = await platform.generateEngineImage({
        requestId,
        prompt: promptText,
        ...(effectiveSize !== "auto" ? { size: effectiveSize } : {}),
        ...(effectiveCount > 1 ? { count: effectiveCount } : {}),
        ...(parsedSteps.value !== undefined ? { steps: parsedSteps.value } : {}),
        ...(parsedSeed.value !== undefined ? { seed: parsedSeed.value } : {}),
        ...(parsedGuidance.value !== undefined ? { guidanceScale: parsedGuidance.value } : {}),
        ...(selected.length ? { loras: selected } : {}),
        ...(computePrecision.float16
          ? { computePrecision: "float16_attention_ffn" as const, ...(computePrecision.compare ? { comparePrecision: true } : {}) }
          : {}),
        ...(activeControl.image
          ? {
              control: {
                imageId: activeControl.image.imageId,
                type: activeControl.type,
                ...(activeControl.model !== "auto" ? { model: activeControl.model } : {}),
                ...(parsedControlScale.value !== undefined ? { scale: parsedControlScale.value } : {}),
                ...(activeControl.type === "depth" && activeControl.estimate ? { estimate: true } : {}),
              },
            }
          : {}),
        ...(output.references ? { references: output.references } : {}),
        ...(output.hdr ? { hdr: output.hdr } : {}),
      });
      if (!mounted.current || runningRef.current !== requestId) return;
      if (result.ok) {
        setNote(imageResultNote(result, output.references?.length ?? 0));
        await refreshGallery();
      } else if (!result.cancelled) {
        setError(result.message);
      }
    } catch (generateError) {
      logger.warn("[ImagesPanel] Generation failed", generateError);
      if (mounted.current) setError(generateError instanceof Error ? generateError.message : String(generateError));
    } finally {
      runningRef.current = null;
      if (mounted.current) { setRunning(null); setProgress(undefined); }
    }
  };

  if (!available) {
    return (
      <p className="text-ui-sm text-foreground-subtle" data-testid="images-unavailable">
        Image generation runs in the Orvlet desktop app on this Mac.
      </p>
    );
  }

  return (
    <div className="space-y-4" data-testid="images-panel">
      {!imageModel ? (
        <div className="flex flex-wrap items-center gap-3" data-testid="images-no-model">
          <p className="text-ui-sm text-foreground-subtle">
            No image model is chosen. In the Library, choose Use for images on an image model (FLUX.1 or Stable
            Diffusion in diffusers format).
          </p>
          <Button type="button" size="sm" variant="outline" onClick={onOpenLibrary}>
            Open Library
          </Button>
        </div>
      ) : (
        <div className="space-y-1">
          <p className="text-ui-sm text-foreground-subtle">
            Image model: <span className="font-mono text-foreground">{imageModel}</span>. Images are made on this Mac by the
            Orvlet Engine and kept in its images folder (the newest 200). Nothing here describes a cloud image service.
          </p>
          {imageOptions ? <ImageOptionsNote options={imageOptions} /> : null}
        </div>
      )}
      <SettingsGroupCard>
        <div className="space-y-3 px-4 py-3">
          <ImagePromptInput structured={structured} captionForm={captionForm} familyName={imageOptions?.familyName}
            captionValue={captionValue} onCaptionChange={setCaptionValue} captionProblems={captionProblems}
            onToggleMode={() => setCaptionText((previous) => !previous)} prompt={prompt} onPromptChange={setPrompt}
            disabled={Boolean(running)} onSubmit={() => { if (!running) void generate(); }} />
          <PromptEnhanceControl kind="image" prompt={prompt} onUse={setPrompt} disabled={Boolean(running)} allowLayout testId="images-enhance" />
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Size
              <Select value={effectiveSize} onValueChange={setSize} disabled={Boolean(running)}>
                <SelectTrigger aria-label="Size" className="w-56" data-testid="images-size">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {sizeChoices.map((choice) => (
                    <SelectItem key={choice.value} value={choice.value}>
                      {choice.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            <ImageCountField choices={countChoices} value={effectiveCount} onChange={setCount} disabled={Boolean(running)} />
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Steps
              <Input
                disabled={Boolean(running)}
                value={steps}
                onChange={(event) => setSteps(event.target.value)}
                placeholder={imageOptions ? `Default (${imageOptions.defaultSteps})` : "Default"}
                inputMode="numeric"
                aria-label="Steps"
                className="w-24"
                data-testid="images-steps"
              />
            </label>
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Seed
              <Input
                disabled={Boolean(running)}
                value={seed}
                onChange={(event) => setSeed(event.target.value)}
                placeholder="Random"
                inputMode="numeric"
                aria-label="Seed"
                className="w-36"
                data-testid="images-seed"
              />
            </label>
            <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
              Guidance
              <Input value={guidanceOffered ? guidance : ""} onChange={(event) => setGuidance(event.target.value)}
                disabled={Boolean(running) || !guidanceOffered} placeholder={guidanceOffered ? "Model default" : "Not used"}
                title={guidanceOffered ? undefined : `${imageOptions?.familyName ?? "This model"} takes no guidance.`}
                inputMode="decimal" aria-label="Guidance" data-testid="images-guidance" className="w-32" />
            </label>
            <ImageComputePrecisionControl choice={computePrecision} onChange={setComputePrecision} disabled={Boolean(running)} />
            <div className="ml-auto flex items-center gap-2">
              {running ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="images-cancel"
                  onClick={() => void platform.cancelEngineImage?.(running)}
                >
                  <XIcon aria-hidden="true" />
                  Cancel
                </Button>
              ) : null}
              <Button
                type="button"
                size="sm"
                disabled={Boolean(running) || picking || !hasPrompt || !imageModel}
                data-testid="images-generate"
                onClick={() => void generate()}
              >
                {running ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : <SparklesIcon aria-hidden="true" />}
                Generate
              </Button>
            </div>
          </div>
          <ImageLoRAList loras={loras} setLoRAs={setLoRAs} disabled={Boolean(running)} picking={picking} canPick={Boolean(platform.selectFiles)} onChoose={() => void chooseLoRAs()} />
          {controlOffered ? (
            <ImageControlSection choice={control} onChange={setControl} controlModels={controlModels} disabled={Boolean(running)}
              picking={picking} canPick={Boolean(platform.pickEngineControlImage)} onChoose={() => void chooseControlImage()} />
          ) : <ImageOptionUnavailable kind="control" options={imageOptions} />}
          <ImageReferenceHdrSection
            hdr={hdr} hdrPeak={hdrPeak} onHdrChange={outputChoices.setHdr} onHdrPeakChange={outputChoices.setHdrPeak}
            references={references} onChoose={() => void outputChoices.choose({ platform, pickingRef, runningRef, mounted, setPicking, setError })}
            gallery={(images ?? []).slice(0, 8)}
            onAddGallery={(id) => void outputChoices.addGallery(id, { platform, images: images ?? [], setError })}
            onWeightChange={outputChoices.setWeight} onRemove={outputChoices.removeAt}
            disabled={Boolean(running)} picking={picking} editingOffered={editingOffered}
            familyName={imageOptions?.familyName} canPick={Boolean(platform.pickEngineImageReferences)} />
          {running ? (
            <div className="space-y-1" data-testid="images-progress">
              <Progress value={imageProgressPercent(progress)} />
              <p className="text-ui-xs text-foreground-subtle">{imageProgressLabel(progress)}</p>
            </div>
          ) : null}
          {error ? (
            <p role="alert" className="text-ui-sm text-destructive" data-testid="images-error">
              {error}
            </p>
          ) : null}
          {note ? (
            <p className="text-ui-xs text-foreground-subtle" data-testid="images-note">
              {note}
            </p>
          ) : null}
        </div>
      </SettingsGroupCard>

      <ImagePlannedFamilies models={libraryModels} totalMemoryBytes={memoryTotalBytes}
        {...(onUseModel ? { onTest: (modelId: string) => {
          void onUseModel(modelId);
          setCaptionText(true);
          setPrompt((previous) => previous.trim() ? previous : "A red cube on a white table, soft studio light");
          setNote("Chosen for images. Press Generate to make the test image.");
        } } : {})} />

      <ImageGallerySection images={images} shown={shown} onShowMore={() => setShown((count) => count + GALLERY_PAGE)}
        imageModel={imageModel} imageOptions={imageOptions} editingOffered={editingOffered} onEdit={setEditing} />
      {editing ? (
        <ImageCanvasEditor key={editing.id} image={editing} gallery={images ?? []} onClose={() => setEditing(null)}
          onCreated={() => void refreshGallery()} onReopen={setEditing} />
      ) : null}
    </div>
  );
}
