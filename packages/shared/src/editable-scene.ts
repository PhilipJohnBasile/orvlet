import { z } from "zod";

export const SCENE_MAX_BYTES = 2 * 1024 * 1024;
const coordinate = z.number().finite().min(-100_000).max(100_000);
const color = z
  .string()
  .regex(/^(#(?:[a-fA-F0-9]{3}|[a-fA-F0-9]{4}|[a-fA-F0-9]{6}|[a-fA-F0-9]{8})|transparent)$/);
export const sceneElementSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    type: z.enum(["rectangle", "ellipse", "text"]),
    x: coordinate,
    y: coordinate,
    width: z.number().finite().min(1).max(100_000),
    height: z.number().finite().min(1).max(100_000),
    angle: z.literal(0),
    strokeColor: color,
    backgroundColor: color,
    fillStyle: z.literal("solid"),
    strokeWidth: z.number().min(0).max(20),
    strokeStyle: z.literal("solid"),
    roughness: z.literal(0),
    opacity: z.number().min(0).max(100),
    groupIds: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)).max(16),
    seed: z.number().int(),
    version: z.number().int().min(1),
    versionNonce: z.number().int(),
    isDeleted: z.literal(false),
    boundElements: z.null(),
    updated: z.number().int().min(0),
    link: z.null(),
    locked: z.literal(false),
    roundness: z.null(),
    text: z.string().max(10_000).optional(),
    originalText: z.string().max(10_000).optional(),
    fontSize: z.number().min(1).max(512).optional(),
    fontFamily: z.literal(2).optional(),
    textAlign: z.literal("left").optional(),
    verticalAlign: z.literal("top").optional(),
    containerId: z.null().optional(),
    autoResize: z.literal(false).optional(),
    lineHeight: z.literal(1.25).optional(),
  })
  .strict()
  .superRefine((element, ctx) => {
    if (
      element.type === "text" &&
      (element.text === undefined ||
        element.fontSize === undefined ||
        element.fontFamily !== 2 ||
        element.textAlign !== "left" ||
        element.verticalAlign !== "top" ||
        element.lineHeight !== 1.25 ||
        element.originalText !== element.text ||
        element.autoResize !== false ||
        element.containerId !== null)
    )
      ctx.addIssue({ code: "custom", message: "Unsupported text fields." });
  });
export const editableSceneSchema = z
  .object({
    type: z.literal("excalidraw"),
    version: z.literal(2),
    source: z.literal("Orvlet"),
    elements: z.array(sceneElementSchema).min(1).max(256),
    appState: z.object({ viewBackgroundColor: color }).strict(),
    files: z.object({}).strict(),
  })
  .strict()
  .superRefine((scene, ctx) => {
    if (new Set(scene.elements.map((element) => element.id)).size !== scene.elements.length)
      ctx.addIssue({ code: "custom", message: "Duplicate scene object identity." });
  });
export type EditableScene = z.infer<typeof editableSceneSchema>;
export type SceneElement = z.infer<typeof sceneElementSchema>;
const escape = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const unescape = (text: string) =>
  text
    .replaceAll("&quot;", '"')
    .replaceAll("&gt;", ">")
    .replaceAll("&lt;", "<")
    .replaceAll("&amp;", "&");
export function sceneJson(scene: EditableScene): string {
  const result = JSON.stringify(editableSceneSchema.parse(scene), null, 2) + "\n";
  if (new TextEncoder().encode(result).length > SCENE_MAX_BYTES)
    throw new Error("Editable scene is too large.");
  return result;
}
export function sceneSvg(scene: EditableScene): string {
  const value = editableSceneSchema.parse(scene);
  const shapes = value.elements
    .map((element) => {
      const common = `id="${element.id}" fill="${element.type === "text" ? element.strokeColor : element.backgroundColor}" stroke="${element.type === "text" ? "none" : element.strokeColor}" stroke-width="${element.strokeWidth}" opacity="${element.opacity / 100}"`;
      if (element.type === "text")
        return `<text ${common} x="${element.x}" y="${element.y + element.fontSize!}" font-family="Helvetica, Arial, sans-serif" font-size="${element.fontSize}">${escape(element.text!)}</text>`;
      if (element.type === "ellipse")
        return `<ellipse ${common} cx="${element.x + element.width / 2}" cy="${element.y + element.height / 2}" rx="${element.width / 2}" ry="${element.height / 2}"/>`;
      return `<rect ${common} x="${element.x}" y="${element.y}" width="${element.width}" height="${element.height}"/>`;
    })
    .join("\n");
  const result = `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">\n<metadata id="orvlet-editable-scene">${escape(sceneJson(value))}</metadata>\n${shapes}\n</svg>\n`;
  if (new TextEncoder().encode(result).length > SCENE_MAX_BYTES)
    throw new Error("Editable scene projection is too large.");
  return result;
}
export function parseEditableScene(text: string): EditableScene {
  if (new TextEncoder().encode(text).length > SCENE_MAX_BYTES)
    throw new Error("Editable scene is too large.");
  if (text.trimStart().startsWith("{")) return editableSceneSchema.parse(JSON.parse(text));
  const match = /^<svg[^>]*>\n<metadata id="orvlet-editable-scene">([\s\S]*?)<\/metadata>\n/.exec(
    text,
  );
  if (!match) throw new Error("This file is not a supported editable scene.");
  const scene = editableSceneSchema.parse(JSON.parse(unescape(match[1]!)));
  if (sceneSvg(scene) !== text)
    throw new Error("Unsupported or changed scene projection. Edit the scene object data instead.");
  return scene;
}
export function starterEditableScene(): EditableScene {
  const base = {
    angle: 0,
    strokeColor: "#222222",
    backgroundColor: "#eeeeee",
    fillStyle: "solid",
    strokeWidth: 2,
    strokeStyle: "solid",
    roughness: 0,
    opacity: 100,
    groupIds: ["example-group"],
    seed: 1,
    version: 1,
    versionNonce: 1,
    isDeleted: false,
    boundElements: null,
    updated: 0,
    link: null,
    locked: false,
    roundness: null,
  } as const;
  return editableSceneSchema.parse({
    type: "excalidraw",
    version: 2,
    source: "Orvlet",
    elements: [
      { ...base, id: "example-shape", type: "rectangle", x: 40, y: 40, width: 400, height: 160 },
      {
        ...base,
        id: "example-text",
        type: "text",
        x: 60,
        y: 75,
        width: 350,
        height: 50,
        text: "Editable scene",
        originalText: "Editable scene",
        fontSize: 32,
        fontFamily: 2,
        textAlign: "left",
        verticalAlign: "top",
        containerId: null,
        autoResize: false,
        lineHeight: 1.25,
      },
    ],
    appState: { viewBackgroundColor: "#ffffff" },
    files: {},
  });
}
export const prepareSceneExportSchema = z
  .object({
    taskId: z.string().min(1).max(128),
    workspacePath: z.string().min(1).max(4096),
    workspaceIdentity: z.string().trim().min(1).max(4096).optional(),
    remoteSessionId: z.string().min(1).max(256).optional(),
    artifactId: z.string().regex(/^[a-f0-9]{24}$/),
    versionHash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type PrepareSceneExport = z.infer<typeof prepareSceneExportSchema>;

export const preparedSceneExportSchema = prepareSceneExportSchema
  .extend({ path: z.string().min(1).max(4096), data: z.string().max(SCENE_MAX_BYTES) })
  .strict();
