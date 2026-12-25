// A2UI document types, limits and catalog ids (specs/a2ui-surfaces.md). Pure: no I/O, network or DOM.
import type { A2uiJson } from "./values.js";

export const A2UI_VERSION = "v0.9";
export const A2UI_BASIC_CATALOG_ID = "https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json";
/** The A2UI-over-MCP guide writes the first; Google's MCP Apps post writes the second. */
export const A2UI_MIME_TYPES = ["application/json+a2ui", "application/a2ui+json"] as const;

export const A2UI_MAX_SOURCE_BYTES = 256 * 1024;
export const A2UI_MAX_MESSAGES = 200;
export const A2UI_MAX_SURFACES = 8;
export const A2UI_MAX_COMPONENTS = 200;
export const A2UI_MAX_CHILD_DEPTH = 24;
export const A2UI_MAX_TEMPLATE_ITEMS = 200;
export const A2UI_MAX_ACTION_CONTEXT = 16;
export const A2UI_MAX_ACTION_VALUE_CHARS = 500;
export const A2UI_MAX_CHECKS = 8;

/** Basic-catalog components Orvlet draws with its own controls. */
export const A2UI_RENDERED_COMPONENTS = [
  "Text",
  "Image",
  "Icon",
  "Row",
  "Column",
  "List",
  "Card",
  "Tabs",
  "Modal",
  "Divider",
  "Button",
  "TextField",
  "CheckBox",
  "ChoicePicker",
  "Slider",
  "DateTimeInput",
  "Video",
  "AudioPlayer",
  "VegaChart",
  "Accordion",
  "Carousel",
  "Tag",
  "Badge",
  "Callout",
  "ToolImage",
  "DataTable",
] as const;
export type A2uiRenderedComponent = (typeof A2UI_RENDERED_COMPONENTS)[number];
const RENDERED = new Set<string>(A2UI_RENDERED_COMPONENTS);

export function isA2uiMimeType(value: unknown): boolean {
  return typeof value === "string" && (A2UI_MIME_TYPES as readonly string[]).includes(value.split(";")[0]!.trim().toLowerCase());
}

export function isRenderedA2uiComponent(name: string): name is A2uiRenderedComponent {
  return RENDERED.has(name);
}

export interface A2uiComponent {
  id: string;
  component: string;
  props: Record<string, unknown>;
  /** The catalog the component resolves to: its own `catalogId`, else the surface default ("" when neither). */
  catalogId: string;
  /** False when the component's catalog is not Orvlet's basic catalog for the surface's dialect. */
  catalogSupported: boolean;
}

export interface A2uiSurface {
  surfaceId: string;
  catalogId: string;
  /** False when the surface's catalog is not the basic catalog; such a surface draws no components. */
  catalogSupported: boolean;
  dialect: A2uiDialect;
  /** The root component id; null until a v0.8 `beginRendering` names it. */
  rootId: string | null;
  /** Requested by the agent; Orvlet never sends the data model back. */
  sendDataModel: boolean;
  components: Map<string, A2uiComponent>;
  dataModel: A2uiJson | undefined;
}

export interface A2uiNote {
  /** Zero-based index of the message the note is about; null for the whole source. */
  index: number | null;
  message: string;
}

export interface A2uiFunctionResponse {
  functionCallId: string;
  value?: A2uiJson;
  error?: { code: "INVALID_FUNCTION_CALL" | "EXECUTION_ERROR"; message: string };
}

export interface A2uiDocument {
  /** In creation order. */
  surfaces: A2uiSurface[];
  notes: A2uiNote[];
  /** Responses to v1.0 `callRendererFunction` messages; computed locally and never transmitted. */
  functionResponses: A2uiFunctionResponse[];
}

export type A2uiDialect = "v0.9" | "v1.0" | "v0.8";

/** One message after version detection and translation, in the shape the reducer applies. */
export interface A2uiEntry {
  /** Zero-based index of the source message. */
  index: number;
  dialect: A2uiDialect;
  message: Record<string, unknown>;
}

export const A2UI_V1_VERSION = "1.0";
export const A2UI_V1_BASIC_CATALOG_ID = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";
export const A2UI_V08_STANDARD_CATALOG_ID = "https://a2ui.org/specification/v0_8/standard_catalog_definition.json";

export function isA2uiBasicCatalog(dialect: A2uiDialect, catalogId: string): boolean {
  return catalogId === (dialect === "v1.0" ? A2UI_V1_BASIC_CATALOG_ID : dialect === "v0.8" ? A2UI_V08_STANDARD_CATALOG_ID : A2UI_BASIC_CATALOG_ID);
}

export const A2UI_VEGACHART_CATALOG_ID = "urn:orvlet:a2ui:catalog:vegachart:v1";

/** The vegachart catalog: Orvlet's id, or any id with a path or URN segment named exactly `vegachart`. */
export function isA2uiVegachartCatalog(catalogId: string): boolean {
  return catalogId === A2UI_VEGACHART_CATALOG_ID || catalogId.split(/[/:?#]/u).some((segment) => segment.toLowerCase() === "vegachart");
}

export const A2UI_MCP_CATALOG_ID = "urn:orvlet:a2ui:catalog:mcp:v1";
const A2UI_MCP_CATALOG_URLS = [
  "https://a2ui.org/specification/v0_9/catalogs/mcp/mcp_catalog.json",
  "https://a2ui.org/specification/v1_0/catalogs/mcp/catalog.json",
];

/** The A2UI MCP catalog (published v0.9 and v1.0 ids), Orvlet's own id, or an id with a segment named exactly `mcp`. */
export function isA2uiMcpCatalog(catalogId: string): boolean {
  return catalogId === A2UI_MCP_CATALOG_ID || A2UI_MCP_CATALOG_URLS.includes(catalogId) || catalogId.split(/[/:?#]/u).some((segment) => segment.toLowerCase() === "mcp");
}

/** Catalogs whose components Orvlet draws: the dialect's basic catalog, the vegachart and the mcp catalogs. */
export function isA2uiRenderableCatalog(dialect: A2uiDialect, catalogId: string): boolean {
  return isA2uiBasicCatalog(dialect, catalogId) || isA2uiVegachartCatalog(catalogId) || isA2uiMcpCatalog(catalogId);
}

export function a2uiModelBytes(model: A2uiJson | undefined): number {
  return model === undefined ? 0 : new TextEncoder().encode(JSON.stringify(model)).byteLength;
}


export const A2UI_SURFACE_ID = /^[\w.:-]{1,128}$/u;
export const A2UI_COMPONENT_ID = /^[\w.:-]{1,128}$/u;

