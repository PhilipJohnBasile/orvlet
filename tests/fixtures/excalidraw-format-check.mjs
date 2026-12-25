// Independent check of a saved `.excalidraw` file against Excalidraw's published file format
// (the `ExportedDataState` JSON written by Excalidraw's "Save to disk", and the element shapes in
// `@excalidraw/element` types: ExcalidrawGenericElement, ExcalidrawTextElement). It is written from
// that public format, not from Orvlet's own schema, and does not import any Orvlet code.
// `@excalidraw/excalidraw` is not a dependency of this repository, so its restore() is not run.
// Fields that newer Excalidraw versions add on load (`index`, `frameId`) are optional here, because
// Excalidraw's restore() fills them in when absent.

const COLOR = /^(transparent|#[0-9a-fA-F]{3,8})$/u;
const SHAPES = new Set(["rectangle", "ellipse", "diamond", "text", "line", "arrow", "freedraw", "image", "frame"]);
const FILL = new Set(["hachure", "cross-hatch", "solid", "zigzag"]);
const STROKE = new Set(["solid", "dashed", "dotted"]);

function fail(path, problem) {
  throw new Error(`Not a valid Excalidraw file: ${path} ${problem}`);
}
const isNumber = (value) => typeof value === "number" && Number.isFinite(value);

function checkElement(element, index, ids) {
  const at = `elements[${index}]`;
  if (!element || typeof element !== "object") fail(at, "is not an object");
  if (typeof element.id !== "string" || element.id.length === 0) fail(`${at}.id`, "must be a non-empty string");
  if (ids.has(element.id)) fail(`${at}.id`, "is duplicated");
  ids.add(element.id);
  if (!SHAPES.has(element.type)) fail(`${at}.type`, `is unknown (${element.type})`);
  for (const key of ["x", "y", "width", "height", "angle", "strokeWidth", "roughness", "opacity", "seed", "version", "versionNonce", "updated"])
    if (!isNumber(element[key])) fail(`${at}.${key}`, "must be a finite number");
  if (element.opacity < 0 || element.opacity > 100) fail(`${at}.opacity`, "must be 0-100");
  for (const key of ["strokeColor", "backgroundColor"])
    if (typeof element[key] !== "string" || !COLOR.test(element[key])) fail(`${at}.${key}`, "must be a CSS hex color or transparent");
  if (!FILL.has(element.fillStyle)) fail(`${at}.fillStyle`, "is unknown");
  if (!STROKE.has(element.strokeStyle)) fail(`${at}.strokeStyle`, "is unknown");
  if (!Array.isArray(element.groupIds) || element.groupIds.some((id) => typeof id !== "string"))
    fail(`${at}.groupIds`, "must be an array of strings");
  if (typeof element.isDeleted !== "boolean") fail(`${at}.isDeleted`, "must be boolean");
  if (typeof element.locked !== "boolean") fail(`${at}.locked`, "must be boolean");
  if (element.boundElements !== null && !Array.isArray(element.boundElements)) fail(`${at}.boundElements`, "must be null or an array");
  if (element.link !== null && typeof element.link !== "string") fail(`${at}.link`, "must be null or a string");
  if (element.roundness !== null && (typeof element.roundness !== "object" || !isNumber(element.roundness.type)))
    fail(`${at}.roundness`, "must be null or { type }");
  if ("frameId" in element && element.frameId !== null && typeof element.frameId !== "string") fail(`${at}.frameId`, "must be null or a string");
  if (element.type === "text") {
    for (const key of ["text", "originalText", "textAlign", "verticalAlign"])
      if (typeof element[key] !== "string") fail(`${at}.${key}`, "must be a string");
    for (const key of ["fontSize", "fontFamily", "lineHeight"])
      if (!isNumber(element[key])) fail(`${at}.${key}`, "must be a number");
    if (element.containerId !== null && typeof element.containerId !== "string") fail(`${at}.containerId`, "must be null or a string");
  }
}

/** Returns a summary on success and throws a readable error otherwise. */
export function checkExcalidrawFile(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    fail("file", "is not JSON");
  }
  if (data?.type !== "excalidraw") fail("type", 'must be "excalidraw"');
  if (data.version !== 2) fail("version", "must be 2");
  if (typeof data.source !== "string") fail("source", "must be a string");
  if (!Array.isArray(data.elements)) fail("elements", "must be an array");
  if (!data.appState || typeof data.appState !== "object") fail("appState", "must be an object");
  if ("viewBackgroundColor" in data.appState && !COLOR.test(data.appState.viewBackgroundColor))
    fail("appState.viewBackgroundColor", "must be a color");
  if (data.files !== undefined && (typeof data.files !== "object" || data.files === null)) fail("files", "must be an object");
  const ids = new Set();
  data.elements.forEach((element, index) => checkElement(element, index, ids));
  for (const element of data.elements)
    if (element.type === "text" && element.containerId && !ids.has(element.containerId))
      fail(`text ${element.id}.containerId`, "points to a missing element");
  return { elements: data.elements.length, types: [...new Set(data.elements.map((element) => element.type))].sort() };
}
