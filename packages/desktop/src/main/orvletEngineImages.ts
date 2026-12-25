import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { ImageWorkspaceStorage } from "./orvletEngineImageWorkspace.js";
import { copyFile, readFile, rename, stat, writeFile } from "node:fs/promises";
import { BrowserWindow, clipboard, dialog, ipcMain, nativeImage, screen, shell, type WebContents } from "electron";
import {
  ENGINE_IMAGE_ID_PATTERN,
  ENGINE_IMAGE_MAX_PNG_BYTES,
  PlatformChannels,
  classifyEngineImageFailure,
  describeEngineImageFailure,
  engineImageGenerateRequestSchema,
  imageWorkspaceRequestSchema,
  isPngBytes,
  type EngineImageActionResult,
  type EngineImageControlPickResult,
  type EngineImageEntry,
  type EngineImageGenerateResult,
  type EngineImageListResult,
  type EngineImageReadResult,
  type EngineImageReferencePickResult,
  type ImageWorkspaceResult,
} from "@orvlet/shared";
import { convertSdrPngToHdr } from "@orvlet/shared/hdr-convert";
import { compareMediaCredentials, inspectMediaCredentials } from "@orvlet/shared/media-credentials";
import { admitImageConditioning, createServiceLogger, type ImageConditioningOptions, type OrvletEngineMediaService } from "@orvlet/services/node";
import { estimateDepthPng } from "./engineImageDepthHint.js";
import {
  checkedEngineImage,
  listEngineImageEntries,
  pngFileDimensions,
  resolveEngineImagePath,
  savedEngineImagesProblem,
} from "./orvletEngineImageFiles.js";

/**
 * The Images panel's operations (specs/orvlet-engine-images.md, "Images panel"): generation through
 * the engine (`response_format: url`, so the engine writes the PNG into its own images folder) and
 * the gallery of that folder. Only file names of the engine's own pattern are accepted, and they are
 * resolved inside `{dataRoot}/engine/images`; the renderer never sees the engine's token.
 */

/** Control images Main keeps per window: the latest few choices, never written anywhere. */
const MAX_CONTROL_IMAGES_PER_WINDOW = 4;
/** Reference images Main keeps per window (row 2691): at most four, bytes only in memory. */
const MAX_REFERENCE_IMAGES_PER_WINDOW = 8;
const MAX_REFERENCES_PER_REQUEST = 4;

const logger = createServiceLogger("image-workspace");

export interface DisplayEdrCapability {
  maxEdrHeadroom: number; maxPeakNits: number; hasXdrHeadroom: boolean; displayLabel?: string;
}
const SDR_REFERENCE_WHITE_NITS = 203;
const MAX_EDR_HEADROOM = 16.0;

export function queryDisplayEdrCapability(params?: {
  sender?: WebContents;
  screenApi?: { getPrimaryDisplay(): Electron.Display; getDisplayMatching(rect: Electron.Rectangle): Electron.Display };
  nativeMaxEdrFactor?: number;
}): DisplayEdrCapability {
  try {
    const api = params?.screenApi ?? screen;
    const win = params?.sender && !params.sender.isDestroyed() ? BrowserWindow.fromWebContents(params.sender) : null;
    const display = win ? api.getDisplayMatching(win.getBounds()) : api.getPrimaryDisplay();
    const factor = typeof params?.nativeMaxEdrFactor === "number" && Number.isFinite(params.nativeMaxEdrFactor) && params.nativeMaxEdrFactor >= 1
      ? Math.min(MAX_EDR_HEADROOM, params.nativeMaxEdrFactor)
      : (display.depthPerComponent ?? 8) >= 10 || (display.displayFrequency ?? 60) >= 120 ? MAX_EDR_HEADROOM : 1.0;
    return {
      maxEdrHeadroom: factor, maxPeakNits: Math.round(SDR_REFERENCE_WHITE_NITS * factor),
      hasXdrHeadroom: factor > 1.0, ...(display.label ? { displayLabel: display.label } : {}),
    };
  } catch { return { maxEdrHeadroom: 1.0, maxPeakNits: SDR_REFERENCE_WHITE_NITS, hasXdrHeadroom: false }; }
}

export function resolveHdrPeakNitsWithHeadroom(
  requestedPeakNits: number, capability: DisplayEdrCapability, options?: { clampToDisplayHeadroom?: boolean },
): { peakNits: number; clampedToDisplay: boolean } {
  const clamped = Math.max(SDR_REFERENCE_WHITE_NITS, Math.min(4000, Math.round(requestedPeakNits)));
  if (options?.clampToDisplayHeadroom && clamped > capability.maxPeakNits) {
    return { peakNits: Math.max(SDR_REFERENCE_WHITE_NITS, capability.maxPeakNits), clampedToDisplay: true };
  }
  return { peakNits: clamped, clampedToDisplay: false };
}

async function readValidatedPng(path: string, errorLabel: string): Promise<{ png: Buffer; width: number; height: number; previewDataUrl: string } | { error: string }> {
  const info = await stat(path);
  if (!info.isFile() || info.size > ENGINE_IMAGE_MAX_PNG_BYTES) return { error: `Choose ${errorLabel} of at most 24 MB.` };
  const png = await readFile(path);
  if (png.length > ENGINE_IMAGE_MAX_PNG_BYTES || !isPngBytes(png)) return { error: `Choose valid ${errorLabel}.` };
  const image = nativeImage.createFromBuffer(png);
  if (image.isEmpty()) return { error: `${errorLabel} could not be read.` };
  const { width, height } = image.getSize();
  const preview = image.resize(width >= height ? { width: Math.min(width, 256) } : { height: Math.min(height, 256) });
  return { png, width, height, previewDataUrl: preview.toDataURL() };
}

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 2_000);
}

/** A generation failure with its kind (specs/orvlet-engine-images.md, "Failures"). */
function generationFailure(error: unknown): EngineImageGenerateResult {
  const failure = {
    status: error instanceof Error && "status" in error && typeof error.status === "number" ? error.status : undefined,
    code: error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined,
    message: message(error),
  };
  return { ok: false, message: describeEngineImageFailure(failure).slice(0, 2_000), kind: classifyEngineImageFailure(failure) };
}

export function registerOrvletEngineImageIpcHandlers(
  media: OrvletEngineMediaService,
  imagesDirectory: () => string,
  /** The conditioning contract (specs/media-conditioning-row1572.md): the chosen model and the engine catalog. */
  conditioning?: ImageConditioningOptions & { imageModel: () => Promise<string | undefined> },
): void {
  // Edit history and designs, next to the images folder (specs/orvlet-engine-image-editing.md).
  const workspace = new ImageWorkspaceStorage(() => join(dirname(imagesDirectory()), "image-workspace.json"));
  // Generation settings of images made in this Main's lifetime (the engine writes only the PNG).
  const known = new Map<string, Partial<EngineImageEntry>>();
  const running = new Map<string, { controller: AbortController; sender: WebContents }>();
  // ControlNet control PNGs chosen in the platform picker (specs/orvlet-engine-controlnet-row1282-v153.md):
  // held in memory for the window that chose them and dropped with it.
  const controlImages = new Map<string, { sender: WebContents; png: Buffer }>();
  // Reference images for conditioning (row 2691), held the same way.
  const referenceImages = new Map<string, { sender: WebContents; png: Buffer; name: string; width: number; height: number }>();

  ipcMain.handle(PlatformChannels.PickEngineControlImage, async (event): Promise<EngineImageControlPickResult> => {
    const sender = event.sender;
    try {
      const window = BrowserWindow.fromWebContents(sender);
      const options = { title: "Choose Control Image", properties: ["openFile" as const], filters: [{ name: "PNG image", extensions: ["png"] }] };
      const chosen = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
      const path = chosen.filePaths[0];
      if (chosen.canceled || !path) return { ok: false, message: "No image chosen.", cancelled: true };
      const validated = await readValidatedPng(path, "a PNG file");
      if ("error" in validated) return { ok: false, message: validated.error };
      const owned = [...controlImages].filter(([, entry]) => entry.sender === sender);
      for (const [id] of owned.slice(0, Math.max(0, owned.length - MAX_CONTROL_IMAGES_PER_WINDOW + 1))) controlImages.delete(id);
      if (!owned.length) sender.once("destroyed", () => { for (const [id, entry] of controlImages) if (entry.sender === sender) controlImages.delete(id); });
      const imageId = randomUUID();
      controlImages.set(imageId, { sender, png: validated.png });
      return { ok: true, imageId, name: basename(path), width: validated.width, height: validated.height, dataUrl: validated.previewDataUrl };
    } catch (error) { return { ok: false, message: message(error) }; }
  });

  ipcMain.handle(PlatformChannels.PickEngineImageReferences, async (event): Promise<EngineImageReferencePickResult> => {
    const sender = event.sender;
    try {
      const window = BrowserWindow.fromWebContents(sender);
      const options = { title: "Choose Reference Images", properties: ["openFile" as const, "multiSelections" as const], filters: [{ name: "PNG image", extensions: ["png"] }] };
      const chosen = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
      if (chosen.canceled || chosen.filePaths.length === 0) return { ok: false, message: "No image chosen.", cancelled: true };
      if (chosen.filePaths.length > MAX_REFERENCES_PER_REQUEST) return { ok: false, message: `Choose at most ${MAX_REFERENCES_PER_REQUEST} reference images.` };
      const picked: Array<{ imageId: string; name: string; width: number; height: number; dataUrl: string; png: Buffer }> = [];
      for (const path of chosen.filePaths) {
        const validated = await readValidatedPng(path, "PNG files");
        if ("error" in validated) return { ok: false, message: validated.error };
        picked.push({ imageId: randomUUID(), name: basename(path), width: validated.width, height: validated.height, dataUrl: validated.previewDataUrl, png: validated.png });
      }
      const owned = [...referenceImages].filter(([, entry]) => entry.sender === sender);
      for (const [id] of owned.slice(0, Math.max(0, owned.length + picked.length - MAX_REFERENCE_IMAGES_PER_WINDOW))) referenceImages.delete(id);
      if (!owned.length) sender.once("destroyed", () => { for (const [id, entry] of referenceImages) if (entry.sender === sender) referenceImages.delete(id); });
      for (const entry of picked) referenceImages.set(entry.imageId, { sender, png: entry.png, name: entry.name, width: entry.width, height: entry.height });
      return { ok: true, references: picked.map(({ png: _png, ...rest }) => rest) };
    } catch (error) { return { ok: false, message: message(error) }; }
  });

  ipcMain.handle(PlatformChannels.GenerateEngineImage, async (event, payload: unknown): Promise<EngineImageGenerateResult> => {
    const parsed = engineImageGenerateRequestSchema.safeParse(payload);
    if (!parsed.success) return { ok: false, message: "The Images panel sent an invalid request." };
    const request = parsed.data;
    for (const png of [request.sourcePng, request.maskPng]) {
      if (png === undefined) continue;
      const bytes = Buffer.from(png, "base64");
      if (bytes.length > ENGINE_IMAGE_MAX_PNG_BYTES || !isPngBytes(bytes)) {
        return { ok: false, message: "The image canvas sent a source or mask that is not a PNG of at most 24 MiB." };
      }
    }
    if (running.has(request.requestId)) return { ok: false, message: "That generation is already running." };
    const controlImage = request.control ? controlImages.get(request.control.imageId) : undefined;
    if (request.control && (!controlImage || controlImage.sender !== event.sender)) {
      return { ok: false, message: "Choose the control image again." };
    }
    // Reference images for conditioning (row 2691): an id is either a file this window chose or one
    // of the engine's own gallery images, read back through the same checked resolver as Read.
    const chosenReferences: Array<{ png: Buffer; name: string; width: number; height: number; weight: number }> = [];
    for (const selection of request.references ?? []) {
      const stored = referenceImages.get(selection.imageId);
      if (stored && stored.sender === event.sender) {
        chosenReferences.push({ png: stored.png, name: stored.name, width: stored.width, height: stored.height, weight: selection.weight ?? 1 });
        continue;
      }
      if (!ENGINE_IMAGE_ID_PATTERN.test(selection.imageId)) return { ok: false, message: "Choose the reference images again." };
      try {
        const png = await readFile(await checkedEngineImage(imagesDirectory(), selection.imageId));
        const size = await pngFileDimensions(await checkedEngineImage(imagesDirectory(), selection.imageId));
        if (!size) return { ok: false, message: "A reference image could not be read." };
        chosenReferences.push({ png, name: selection.imageId, width: size.width, height: size.height, weight: selection.weight ?? 1 });
      } catch (error) {
        return { ok: false, message: `A reference image could not be read: ${message(error)}` };
      }
    }
    // A photo chosen for a depth condition can be turned into a depth map on this Mac (row 2630);
    // the engine receives the same ready-made map it has always accepted.
    let controlPng = controlImage?.png;
    let estimatedControl: ReturnType<typeof estimateDepthPng> | undefined;
    if (request.control?.estimate && controlPng) {
      try {
        estimatedControl = estimateDepthPng(controlPng);
        controlPng = estimatedControl.png;
      } catch (error) {
        return { ok: false, message: message(error) };
      }
    }
    // A control, source or mask is checked against the chosen model's profile from the engine
    // catalog before anything runs; a refusal names each violated rule.
    const imageModel = conditioning ? (await conditioning.imageModel())?.trim() : undefined;
    const admitted = conditioning && imageModel
      ? await admitImageConditioning(conditioning, imageModel, {
          ...(request.size ? { size: request.size } : {}),
          ...(request.sourcePng !== undefined ? { sourcePng: request.sourcePng } : {}),
          ...(request.maskPng !== undefined ? { maskPng: request.maskPng } : {}),
          ...(request.control && controlPng
            ? { control: { png: controlPng.toString("base64"), type: request.control.type, ...(request.control.scale !== undefined ? { scale: request.control.scale } : {}) } }
            : {}),
        }).catch((error: unknown) => ({ ok: false as const, message: `The model's conditioning profile could not be read: ${message(error)}` }))
      : ({ ok: true } as const);
    if (!admitted.ok) return { ok: false, message: admitted.message.slice(0, 2_000) };
    const controller = new AbortController();
    const sender = event.sender;
    running.set(request.requestId, { controller, sender });
    const destroyed = () => controller.abort();
    sender.once("destroyed", destroyed);
    try {
      const result = await media.generateImage({
        prompt: request.prompt,
        ...(request.count !== undefined ? { count: request.count } : {}),
        ...(request.size ? { size: request.size } : {}),
        ...(request.steps !== undefined ? { steps: request.steps } : {}),
        ...(request.seed !== undefined ? { seed: request.seed } : {}),
        ...(request.guidanceScale !== undefined ? { guidanceScale: request.guidanceScale } : {}),
        ...(request.loras !== undefined ? { loras: request.loras } : {}),
        ...(request.computePrecision !== undefined ? { computePrecision: request.computePrecision } : {}),
        ...(request.comparePrecision !== undefined ? { comparePrecision: request.comparePrecision } : {}),
        ...(request.sourcePng !== undefined ? { sourcePng: request.sourcePng } : {}),
        ...(request.maskPng !== undefined ? { maskPng: request.maskPng } : {}),
        ...(request.strength !== undefined ? { strength: request.strength } : {}),
        ...(request.control && controlPng
          ? {
              control: {
                png: controlPng.toString("base64"),
                type: request.control.type,
                ...(request.control.model !== undefined ? { model: request.control.model } : {}),
                ...(request.control.scale !== undefined ? { scale: request.control.scale } : {}),
              },
            }
          : {}),
        ...(chosenReferences.length
          ? { references: chosenReferences.map((reference) => ({ png: reference.png.toString("base64"), weight: reference.weight })) }
          : {}),
        responseFormat: "url",
        signal: controller.signal,
        onProgress: (progress) => {
          if (!sender.isDestroyed()) {
            sender.send(PlatformChannels.EngineImageProgress, { requestId: request.requestId, ...progress });
          }
        },
      });
      const folder = imagesDirectory();
      const images: EngineImageEntry[] = [];
      const dimensions: Array<{ width: number; height: number } | undefined> = [];
      for (const image of result.images) {
        // The engine names the file; Main uses only its name, inside the folder it knows.
        const id = image.path?.split("/").pop();
        const path = resolveEngineImagePath(folder, id);
        if (!id || !path) continue;
        // Row 2691: HDR output converts the 8-bit PNG the engine wrote into a 16-bit BT.2020/PQ
        // PNG with a cICP chunk, in place and atomically, so the gallery and viewer see one file.
        let hdrPeakNits: number | undefined;
        if (request.hdr) {
          try {
            const edrCapability = queryDisplayEdrCapability({ sender });
            const resolvedHdr = resolveHdrPeakNitsWithHeadroom(request.hdr.peakNits, edrCapability);
            hdrPeakNits = resolvedHdr.peakNits;
            logger.info("Converting image to HDR PNG", {
              peakNits: hdrPeakNits,
              maxEdrHeadroom: edrCapability.maxEdrHeadroom,
              hasXdrHeadroom: edrCapability.hasXdrHeadroom,
            });
            const converted = convertSdrPngToHdr(await readFile(path), { peakNits: hdrPeakNits });
            const temporary = `${path}.hdr-${randomUUID()}.tmp`;
            await writeFile(temporary, converted);
            await rename(temporary, path);
          } catch (error) {
            return { ok: false, message: `The HDR conversion failed: ${message(error)}`, kind: "failed" };
          }
        }
        const info = await stat(path).catch(() => undefined);
        if (!info?.isFile()) continue;
        dimensions.push(await pngFileDimensions(path).catch(() => undefined));
        const details = {
          seed: image.seed,
          width: result.width,
          height: result.height,
          steps: result.steps,
          model: result.model,
          prompt: request.prompt,
          ...(result.control
            ? { control: estimatedControl ? { ...result.control, estimated: true } : result.control }
            : {}),
          ...(result.computePrecision ? { computePrecision: result.computePrecision } : {}),
          ...(chosenReferences.length
            ? { references: chosenReferences.map((reference) => ({ name: reference.name, width: reference.width, height: reference.height, weight: reference.weight })) }
            : {}),
          ...(hdrPeakNits !== undefined ? { hdr: { peakNits: hdrPeakNits } } : {}),
        };
        known.set(id, details);
        images.push({ ...details, id, createdAt: info.mtimeMs, bytes: info.size });
      }
      if (images.length === 0) return { ok: false, message: "The Orvlet Engine did not save the image in its images folder." };
      // Lineage of a canvas edit is recorded only now that the result files exist.
      if (request.edit) {
        const edit = request.edit;
        for (const image of images) {
          try {
            await workspace.record({
              id: randomUUID(),
              imageId: image.id,
              parentImageId: edit.parentImageId,
              createdAt: Math.round(image.createdAt),
              prompt: request.prompt,
              ...(edit.regionNote ? { regionNote: edit.regionNote } : {}),
              ...(edit.designId ? { designId: edit.designId } : {}),
              ...(edit.referenceIds?.length ? { referenceIds: edit.referenceIds } : {}),
              ...(edit.sketch ? { sketch: true } : {}),
              ...(result.model ? { model: result.model } : {}),
              ...(image.seed !== undefined ? { seed: image.seed } : {}),
            });
          } catch (recordError) {
            logger.warn("[ImageWorkspace] The edit history could not be written", recordError);
          }
        }
      }
      // Each saved file must have the size asked for (or the source's, for an edit without a size),
      // and the count must match; a mismatch is reported, never shown as a success.
      const problem = savedEngineImagesProblem(request, result, dimensions);
      if (problem) return { ok: false, message: problem, kind: "output-mismatch" };
      let retained: { profileId: string; manifestPath: string } | undefined;
      if ("retain" in admitted && admitted.retain) {
        retained = await admitted.retain().catch((retainError: unknown) => {
          logger.warn("[ImagesPanel] The conditioning assets could not be retained", retainError);
          return undefined;
        });
      }
      return {
        ok: true,
        images,
        model: result.model,
        seconds: result.seconds,
        ...(retained ? { conditioning: retained } : {}),
        ...(result.loadSeconds !== undefined ? { loadSeconds: result.loadSeconds } : {}),
      };
    } catch (error) {
      if (controller.signal.aborted) return { ok: false, message: "Generation was cancelled.", cancelled: true };
      return generationFailure(error);
    } finally {
      running.delete(request.requestId);
      if (!sender.isDestroyed()) sender.removeListener("destroyed", destroyed);
    }
  });

  ipcMain.handle(PlatformChannels.CancelEngineImage, (event, requestId: unknown): void => {
    const entry = typeof requestId === "string" ? running.get(requestId) : undefined;
    // Only the window that started a generation can cancel it.
    if (entry && entry.sender === event.sender) entry.controller.abort();
  });

      ipcMain.handle(PlatformChannels.EngineImageWorkspace, async (_event, payload: unknown): Promise<ImageWorkspaceResult> => {
    const parsed = imageWorkspaceRequestSchema.safeParse(payload);
    if (!parsed.success) return { ok: false, message: "The Images panel sent an invalid workspace request." };
    try {
      const present = new Set((await listEngineImageEntries(imagesDirectory(), new Map())).map((entry) => entry.id));
      return await workspace.handle(parsed.data, present);
    } catch (error) { return { ok: false, message: message(error) }; }
  });

  ipcMain.handle(PlatformChannels.ListEngineImages, async (): Promise<EngineImageListResult> => {
    try { return { ok: true, images: await listEngineImageEntries(imagesDirectory(), known) }; }
    catch (error) { return { ok: false, message: message(error) }; }
  });

  ipcMain.handle(PlatformChannels.ReadEngineImage, async (_event, id: unknown): Promise<EngineImageReadResult> => {
    try {
      const bytes = await readFile(await checkedEngineImage(imagesDirectory(), id));
      return { ok: true, dataUrl: `data:image/png;base64,${bytes.toString("base64")}` };
    } catch (error) { return { ok: false, message: message(error) }; }
  });

  ipcMain.handle(PlatformChannels.SaveEngineImage, async (event, id: unknown): Promise<EngineImageActionResult> => {
    try {
      const path = await checkedEngineImage(imagesDirectory(), id);
      const window = BrowserWindow.fromWebContents(event.sender);
      const options = { title: "Save Image", defaultPath: String(id), filters: [{ name: "PNG image", extensions: ["png"] }] };
      const chosen = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
      if (chosen.canceled || !chosen.filePath) return { ok: false, message: "Not saved.", cancelled: true };
      await copyFile(path, chosen.filePath);
      const comparison = compareMediaCredentials(
        inspectMediaCredentials(new Uint8Array(await readFile(path))),
        inspectMediaCredentials(new Uint8Array(await readFile(chosen.filePath))),
      );
      return { ok: true, path: chosen.filePath, credentials: { outcome: comparison.outcome, detail: comparison.detail } };
    } catch (error) { return { ok: false, message: message(error) }; }
  });

  ipcMain.handle(PlatformChannels.CopyEngineImage, async (_event, id: unknown): Promise<EngineImageActionResult> => {
    try {
      const path = await checkedEngineImage(imagesDirectory(), id);
      const image = nativeImage.createFromPath(path);
      if (image.isEmpty()) return { ok: false, message: "The image could not be read." };
      clipboard.writeImage(image);
      const original = inspectMediaCredentials(new Uint8Array(await readFile(path)));
      return original.presence === "present"
        ? { ok: true, credentials: { outcome: "stripped", detail: "Copied the pixels only. The clipboard does not carry this image's Content Credentials; use Save… to keep them." } }
        : { ok: true };
    } catch (error) { return { ok: false, message: message(error) }; }
  });

  ipcMain.handle(PlatformChannels.RevealEngineImage, async (_event, id: unknown): Promise<EngineImageActionResult> => {
    try { shell.showItemInFolder(await checkedEngineImage(imagesDirectory(), id)); return { ok: true }; }
    catch (error) { return { ok: false, message: message(error) }; }
  });
}
