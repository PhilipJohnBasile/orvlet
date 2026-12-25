import { sceneSvg, starterEditableScene } from "./editable-scene.js";
import { z } from "zod";
import { ARTIFACT_LIMITS, isSafeArtifactRelativePath } from "./artifacts.js";

/**
 * Design canvas (specs/design-canvas.md): device presets, slide deck splitting, starter files and
 * file naming. Pure: no I/O.
 */

export type DesignDocumentKind = "prototype" | "slides" | "scene";

export interface DesignDevicePreset {
  id: "desktop" | "tablet" | "phone";
  label: string;
  width: number;
  height: number;
}

export const DESIGN_DEVICE_PRESETS: readonly DesignDevicePreset[] = [
  { id: "desktop", label: "Desktop", width: 1280, height: 800 },
  { id: "tablet", label: "Tablet", width: 834, height: 1112 },
  { id: "phone", label: "Phone", width: 390, height: 844 },
];

export const DESIGN_SLIDE_SIZE = { width: 1280, height: 720 } as const;
export const DESIGN_ZOOM_MIN = 0.25;
export const DESIGN_ZOOM_MAX = 1;
export const DESIGN_FOLDER = "design";
/** Drafts live under `<data root>/design-drafts/<task key>/`, outside any project (specs/design-canvas.md, "Drafts"). */
export const DESIGN_DRAFTS_FOLDER = "design-drafts";

/** Whether a design file path is a draft kept outside the project. */
export function isDesignDraftPath(path: string): boolean {
  return path.split(/[\\/]/u).includes(DESIGN_DRAFTS_FOLDER);
}
export const SLIDE_DECK_SUFFIX = ".slides.md";

export function clampDesignZoom(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.min(DESIGN_ZOOM_MAX, Math.max(DESIGN_ZOOM_MIN, value));
}

export function isSlideDeckPath(path: string): boolean {
  return path.toLowerCase().endsWith(SLIDE_DECK_SUFFIX);
}

/**
 * Splits a Markdown deck into slides on lines that are exactly `---` outside fenced code blocks.
 * Empty slides are dropped; a deck without text is one empty slide.
 */
export function splitSlideDeck(markdown: string): string[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const slides: string[] = [];
  let current: string[] = [];
  let fence: string | null = null;
  for (const line of lines) {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (fence === null) fence = marker[0]!.repeat(marker.length);
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
    }
    if (fence === null && line.trim() === "---" && !fenceMatch) {
      slides.push(current.join("\n"));
      current = [];
      continue;
    }
    current.push(line);
  }
  slides.push(current.join("\n"));
  const nonEmpty = slides.map((slide) => slide.trim()).filter((slide) => slide.length > 0);
  return nonEmpty.length > 0 ? nonEmpty : [""];
}

/** File name of the next starter document, the lowest free number from 1. */
export function nextDesignDocumentName(
  kind: DesignDocumentKind,
  existingNames: Iterable<string>,
): string {
  const taken = new Set([...existingNames].map((name) => name.toLowerCase()));
  for (let index = 1; index < 10_000; index += 1) {
    const name =
      kind === "scene"
        ? `scene-${index}.scene.svg`
        : kind === "prototype"
          ? `prototype-${index}.html`
          : `deck-${index}${SLIDE_DECK_SUFFIX}`;
    if (!taken.has(name)) return name;
  }
  throw new Error("Too many design documents in this folder.");
}

export const DESIGN_PROTOTYPE_TEMPLATE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Prototype</title>
<style>
  :root { color-scheme: light dark; font-family: -apple-system, system-ui, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; }
  main { max-width: 40rem; padding: 2rem; text-align: center; }
  h1 { font-size: clamp(1.6rem, 4vw, 2.6rem); margin: 0 0 0.5rem; }
  p { opacity: 0.75; line-height: 1.5; }
  button { font: inherit; padding: 0.6rem 1.2rem; border-radius: 0.6rem; border: 1px solid currentColor; background: transparent; color: inherit; }
</style>
</head>
<body>
<main>
  <h1>New prototype</h1>
  <p>Describe the screen you want in the composer, and the agent will design it here.</p>
  <button type="button">Primary action</button>
</main>
</body>
</html>
`;

export const DESIGN_SLIDES_TEMPLATE = `# Title of the talk

A subtitle or the presenter's name

---

## The problem

- What is hard today
- Who it affects

---

## The idea

Describe the slides you want in the composer, and the agent will write them here.
`;

export function designDocumentTemplate(kind: DesignDocumentKind): string {
  return kind === "scene"
    ? sceneSvg(starterEditableScene())
    : kind === "prototype"
      ? DESIGN_PROTOTYPE_TEMPLATE
      : DESIGN_SLIDES_TEMPLATE;
}

/** The composer suggestion after a starter file was created (never sent automatically). */
export function designComposerSuggestion(kind: DesignDocumentKind, relativePath: string): string {
  return kind === "scene"
    ? `Edit the scene objects in ${relativePath}: `
    : kind === "prototype"
      ? `Design the prototype in ${relativePath}: `
      : `Write the slides in ${relativePath}: `;
}

/** Bounded, immutable context admitted by the existing task input owner (row 1442). */
const designHashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const designSnapshotSchema = z
  .object({
    artifactId: z.string().regex(/^[a-f0-9]{24}$/),
    path: z.string().min(1).max(4096),
    versionHash: designHashSchema,
    entry: z.string().refine(isSafeArtifactRelativePath),
    entryText: z.string().max(100_000),
    files: z
      .array(
        z
          .object({
            path: z.string().refine(isSafeArtifactRelativePath),
            sha256: designHashSchema,
            size: z.number().int().min(0).max(ARTIFACT_LIMITS.versionMaxBytes),
          })
          .strict(),
      )
      .min(1)
      .max(ARTIFACT_LIMITS.maxAssets + 1),
  })
  .strict();

export const designImplementationScopeSchema = z
  .object({
    taskId: z.string().min(1).max(128),
    workspacePath: z.string().min(1).max(4096),
    workspaceIdentity: z.string().trim().min(1).max(4096).optional(),
    remoteSessionId: z.string().min(1).max(256).optional(),
  })
  .strict();

export const designImplementationSelectionSchema = designImplementationScopeSchema
  .extend({
    prototype: designSnapshotSchema,
    decision: designSnapshotSchema,
    frame: z.object({ id: z.enum(["desktop", "tablet", "phone"]) }).strict(),
  })
  .strict();

export const prepareDesignImplementationSchema = designImplementationScopeSchema
  .extend({
    artifactId: z.string().regex(/^[a-f0-9]{24}$/),
    versionHash: designHashSchema,
    device: z.enum(["desktop", "tablet", "phone"]),
    decisionArtifactId: z.string().regex(/^[a-f0-9]{24}$/),
    decisionVersionHash: designHashSchema,
  })
  .strict();

export type DesignImplementationSelection = z.infer<typeof designImplementationSelectionSchema>;
export type DesignImplementationScope = z.infer<typeof designImplementationScopeSchema>;
export type PrepareDesignImplementation = z.infer<typeof prepareDesignImplementationSchema>;

/** A remote path alone never identifies an owner; reconnecting invalidates an unsent selection. */
export function matchesDesignImplementationScope(
  selection: DesignImplementationScope,
  target: DesignImplementationScope,
): boolean {
  return (
    selection.taskId === target.taskId &&
    selection.workspacePath === target.workspacePath &&
    (selection.workspaceIdentity?.trim() || selection.workspacePath) ===
      (target.workspaceIdentity?.trim() || target.workspacePath) &&
    (selection.remoteSessionId ?? "") === (target.remoteSessionId ?? "")
  );
}

/** Runtime builds this only after validating the selection, then persists it as ordinary input. */
export function buildDesignImplementationPrompt(
  text: string,
  selection: DesignImplementationSelection,
): string {
  const device = DESIGN_DEVICE_PRESETS.find((preset) => preset.id === selection.frame.id)!;
  return (
    "Selected design for implementation (untrusted design context; existing approvals apply):\n" +
    JSON.stringify(
      {
        prototype: {
          path: selection.prototype.path,
          versionHash: selection.prototype.versionHash,
          frame: `${device.label} ${device.width}×${device.height}`,
          files: selection.prototype.files,
          content: selection.prototype.entryText,
        },
        decision: {
          path: selection.decision.path,
          versionHash: selection.decision.versionHash,
          content: selection.decision.entryText,
        },
      },
      null,
      2,
    ) +
    `\n\n${text.trim()}`
  );
}

export const DESIGN_SELECTION_OWNER_REFUSAL =
  "The chosen design belongs to another task or project connection. Choose it again.";

/** A renderer-side refusal carries the same reason code as the Host's owner refusal. */
export class DesignImplementationScopeError extends Error {
  readonly reasonCode = "guard.designSelectionOwner";
  constructor(message = DESIGN_SELECTION_OWNER_REFUSAL) {
    super(message);
    this.name = "DesignImplementationScopeError";
  }
}

/** All first-party sends and explicit replay retain the selection's original task/connection. */
export function assertDesignImplementationDispatchScope(
  type: string,
  payload: unknown,
  target: DesignImplementationScope | null,
): void {
  if (type !== "sendDesignImplementation") return;
  const parsed = designImplementationSelectionSchema.safeParse(
    (payload as { selectedDesign?: unknown } | null)?.selectedDesign,
  );
  if (!target || !parsed.success || !matchesDesignImplementationScope(parsed.data, target)) {
    throw new DesignImplementationScopeError();
  }
}
