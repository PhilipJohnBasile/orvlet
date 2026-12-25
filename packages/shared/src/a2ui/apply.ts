// The A2UI surface reducer (specs/a2ui-surfaces.md): applies translated entries in order to a local
// surface table. Pure: no I/O, network or DOM.
import { answerRendererFunction } from "./functionCalls.js";
import {
  A2UI_COMPONENT_ID,
  A2UI_MAX_COMPONENTS,
  A2UI_MAX_MESSAGES,
  A2UI_MAX_SURFACES,
  A2UI_SURFACE_ID,
  A2UI_V08_STANDARD_CATALOG_ID,
  A2UI_VERSION,
  a2uiModelBytes,
  isA2uiRenderableCatalog,
  type A2uiDialect,
  type A2uiDocument,
  type A2uiEntry,
  type A2uiFunctionResponse,
  type A2uiNote,
  type A2uiSurface,
} from "./types.js";
import { A2UI_MAX_MODEL_BYTES, a2uiText, isA2uiRecord, isBoundedA2uiJson, parseA2uiPointer, setA2uiValue, type A2uiJson } from "./values.js";

const MESSAGE_KEYS = ["createSurface", "updateComponents", "updateDataModel", "deleteSurface"] as const;
const INTERNAL_KEYS = [...MESSAGE_KEYS, "beginRendering", "callRendererFunction"] as const;
const MAX_FUNCTION_RESPONSES = 50;

function newSurface(surfaceId: string, catalogId: string, dialect: A2uiDialect, sendDataModel: boolean): A2uiSurface {
  return {
    surfaceId,
    catalogId,
    // A v1.0 surface resolves catalogs per component; the others use the surface catalog for everything.
    catalogSupported: dialect === "v1.0" || isA2uiRenderableCatalog(dialect, catalogId),
    dialect,
    rootId: dialect === "v0.8" ? null : "root",
    sendDataModel,
    components: new Map(),
    dataModel: undefined,
  };
}

/** Applies entries in order; invalid ones are skipped with a note and later ones still apply. */
export function applyA2uiEntries(entries: readonly A2uiEntry[], initialNotes: readonly A2uiNote[], sourceMessages: number): A2uiDocument {
  const surfaces = new Map<string, A2uiSurface>();
  const notes: A2uiNote[] = [...initialNotes];
  const functionResponses: A2uiFunctionResponse[] = [];
  if (sourceMessages > A2UI_MAX_MESSAGES) notes.push({ index: null, message: `Only the first ${A2UI_MAX_MESSAGES} messages are applied.` });
  let refusedSurface = -1;
  for (const { index, dialect, message } of entries) {
    if (index === refusedSurface) continue;
    const note = (text: string) => notes.push({ index, message: text });
    if (dialect === "v0.9") {
      if (!isA2uiRecord(message)) {
        note("A message must be a JSON object.");
        continue;
      }
      if (message.version !== A2UI_VERSION) {
        note(`Unsupported A2UI version ${JSON.stringify(a2uiText(message.version as A2uiJson).slice(0, 20))}; Orvlet renders v0.9.`);
        continue;
      }
      const kinds = MESSAGE_KEYS.filter((key) => Object.hasOwn(message, key));
      const extra = Object.keys(message).filter((key) => key !== "version" && !(MESSAGE_KEYS as readonly string[]).includes(key));
      if (kinds.length !== 1 || extra.length > 0) {
        note(extra.length ? `Unknown message ${JSON.stringify(extra[0]!.slice(0, 40))}.` : "A message has exactly one of createSurface, updateComponents, updateDataModel or deleteSurface.");
        continue;
      }
    }
    const kind = INTERNAL_KEYS.find((key) => Object.hasOwn(message, key));
    if (!kind) {
      note("A message has no known kind.");
      continue;
    }
    const body = message[kind];
    if (!isA2uiRecord(body)) {
      note(`${kind} must be an object.`);
      continue;
    }
    if (kind === "callRendererFunction") {
      if (functionResponses.length < MAX_FUNCTION_RESPONSES) functionResponses.push(answerRendererFunction(body, surfaces));
      continue;
    }
    if (typeof body.surfaceId !== "string" || !A2UI_SURFACE_ID.test(body.surfaceId)) {
      note(`${kind} needs a surfaceId of 1-128 letters, digits, _ . : or -.`);
      continue;
    }
    const surfaceId = body.surfaceId;
    if (kind === "createSurface") {
      const catalogId = typeof body.catalogId === "string" ? body.catalogId : "";
      if ((dialect !== "v1.0" && !catalogId) || catalogId.length > 512) {
        note("createSurface needs a catalogId.");
        refusedSurface = index;
        continue;
      }
      if (dialect === "v1.0" && surfaces.has(surfaceId)) {
        note(`INTEGRITY_ERROR: createSurface.surfaceId ${JSON.stringify(surfaceId)} already exists; delete it first.`);
        refusedSurface = index;
        continue;
      }
      if (!surfaces.has(surfaceId) && surfaces.size >= A2UI_MAX_SURFACES) {
        note(`Only ${A2UI_MAX_SURFACES} surfaces can be shown.`);
        refusedSurface = index;
        continue;
      }
      surfaces.delete(surfaceId);
      surfaces.set(surfaceId, newSurface(surfaceId, catalogId, dialect, body.sendDataModel === true));
      continue;
    }
    let surface = surfaces.get(surfaceId);
    if (!surface && body.implicit === true && dialect === "v0.8") {
      if (surfaces.size >= A2UI_MAX_SURFACES) {
        note(`Only ${A2UI_MAX_SURFACES} surfaces can be shown.`);
        continue;
      }
      surface = newSurface(surfaceId, A2UI_V08_STANDARD_CATALOG_ID, "v0.8", false);
      surfaces.set(surfaceId, surface);
    }
    if (!surface) {
      note(`${kind} names surface ${JSON.stringify(surfaceId)}, which was not created.`);
      continue;
    }
    if (kind === "deleteSurface") {
      surfaces.delete(surfaceId);
      continue;
    }
    if (kind === "beginRendering") {
      if (typeof body.root !== "string" || !A2UI_COMPONENT_ID.test(body.root)) {
        note("beginRendering.root needs a component id.");
        continue;
      }
      surface.rootId = body.root;
      if (typeof body.catalogId === "string" && body.catalogId) {
        surface.catalogId = body.catalogId.slice(0, 512);
        surface.catalogSupported = isA2uiRenderableCatalog("v0.8", surface.catalogId);
        for (const component of surface.components.values()) Object.assign(component, { catalogId: surface.catalogId, catalogSupported: surface.catalogSupported });
      }
      continue;
    }
    if (kind === "updateComponents") {
      if (!Array.isArray(body.components)) {
        note("updateComponents needs a components list.");
        continue;
      }
      for (const [position, raw] of body.components.entries()) {
        if (!isA2uiRecord(raw) || typeof raw.id !== "string" || !A2UI_COMPONENT_ID.test(raw.id) || typeof raw.component !== "string" || !raw.component || raw.component.length > 64) {
          note(`components.${position} needs an id of 1-128 letters, digits, _ . : or - and a component name.`);
          continue;
        }
        if (!surface.components.has(raw.id) && surface.components.size >= A2UI_MAX_COMPONENTS) {
          note(`A surface holds at most ${A2UI_MAX_COMPONENTS} components.`);
          break;
        }
        const { id, component, catalogId: ownCatalog, ...props } = raw;
        const catalogId = typeof ownCatalog === "string" && ownCatalog ? ownCatalog.slice(0, 512) : surface.catalogId;
        surface.components.set(id as string, {
          id: id as string,
          component: component as string,
          props,
          catalogId,
          catalogSupported: surface.dialect === "v1.0" ? isA2uiRenderableCatalog("v1.0", catalogId) : surface.catalogSupported,
        });
      }
      continue;
    }
    // updateDataModel
    const path = body.path === undefined ? "/" : body.path;
    const segments = typeof path === "string" ? parseA2uiPointer(path) : null;
    if (!segments) {
      note("updateDataModel has an invalid JSON Pointer path.");
      continue;
    }
    if (Object.hasOwn(body, "value") && !isBoundedA2uiJson(body.value)) {
      note("updateDataModel value is not bounded JSON.");
      continue;
    }
    const next = setA2uiValue(surface.dataModel, segments, Object.hasOwn(body, "value") ? (body.value as A2uiJson) : undefined);
    if (a2uiModelBytes(next) > A2UI_MAX_MODEL_BYTES) {
      note("The data model would exceed 64 KiB; the update was skipped.");
      continue;
    }
    surface.dataModel = next;
  }
  return { surfaces: [...surfaces.values()], notes, functionResponses };
}
