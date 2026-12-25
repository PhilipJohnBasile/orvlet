// Public presentation contract. No browser, process, filesystem or transcript state.
export const TUI_RASTER_LIMITS = Object.freeze({
  sourceBytes: 32_768, previewBytes: 262_144, pending: 8, pixels: 1_048_576,
  pngBytes: 4_194_304, cacheBytes: 16_777_216, cacheEntries: 32,
  launchMs: 10_000, requestMs: 5_000, cleanupMs: 2_000,
});
export const TUI_RASTER_VERSION = "orvlet-native-svg-mathml/v2";
export type TuiRasterKind = "mermaid" | "display-math";
export type TuiRasterTheme = "dark" | "light";
export type TuiRasterRequest = {
  version: 1; requestId: string; epoch: number; kind: TuiRasterKind;
  source: string; widthCells: number; theme: TuiRasterTheme;
};
export type TuiRasterReason =
  | "unavailable" | "invalid-source" | "invalid-assets" | "invalid-raster"
  | "busy" | "timeout" | "render-failed" | "disposed";
export type TuiRasterResult =
  | { status: "ok"; requestId: string; epoch: number; sourceDigest: string;
      rendererVersion: typeof TUI_RASTER_VERSION; width: number; height: number; rgba: Uint8Array }
  | { status: "fallback"; reason: TuiRasterReason }
  | { status: "cancelled" };
export interface TuiMarkdownRasterizer {
  render(request: TuiRasterRequest, signal: AbortSignal): Promise<TuiRasterResult>;
  dispose(): Promise<void>;
}
export interface TuiRasterAssetManifest {
  version: 1;
  rendererVersion: typeof TUI_RASTER_VERSION;
  files: { path: string; bytes: number; sha256: string; contentType: string }[];
}
export function isTuiRasterRequest(value: unknown): value is TuiRasterRequest {
  if (!value || typeof value !== "object") return false;
  const r = value as TuiRasterRequest;
  return r.version === 1 && typeof r.requestId === "string" && /^[a-zA-Z0-9_-]{1,96}$/u.test(r.requestId)
    && Number.isSafeInteger(r.epoch) && r.epoch >= 0
    && (r.kind === "mermaid" || r.kind === "display-math")
    && typeof r.source === "string" && r.source.length > 0 && r.source.length <= TUI_RASTER_LIMITS.sourceBytes
    && new TextEncoder().encode(r.source).byteLength <= TUI_RASTER_LIMITS.sourceBytes
    && ![...r.source].some((char) => { const code = char.charCodeAt(0); return code < 32 && ![9, 10, 13].includes(code) || code >= 127 && code <= 159; })
    && Number.isInteger(r.widthCells) && r.widthCells >= 20 && r.widthCells <= 240
    && (r.theme === "dark" || r.theme === "light");
}
export function isTuiRasterResult(value: unknown, request: TuiRasterRequest): value is Extract<TuiRasterResult, { status: "ok" }> {
  if (!value || typeof value !== "object") return false;
  const r = value as Extract<TuiRasterResult, { status: "ok" }>;
  return r.status === "ok" && r.requestId === request.requestId && r.epoch === request.epoch
    && r.rendererVersion === TUI_RASTER_VERSION && /^[a-f0-9]{64}$/u.test(r.sourceDigest)
    && Number.isInteger(r.width) && Number.isInteger(r.height) && r.width > 0 && r.height > 0
    && r.width === request.widthCells * 8 && r.height <= 4096
    && r.width * r.height <= TUI_RASTER_LIMITS.pixels
    && r.rgba instanceof Uint8Array && r.rgba.byteLength === r.width * r.height * 4;
}
export function admittedGraphicalSource(kind: TuiRasterKind, source: string): boolean {
  if (source.length > TUI_RASTER_LIMITS.sourceBytes || new TextEncoder().encode(source).byteLength > TUI_RASTER_LIMITS.sourceBytes) return false;
  if (kind === "display-math") return true; // KaTeX trust:false and per-render macros own TeX admission.
  return !/(?:%%\s*\{|^\s*---|^\s*(?:click|link|style|classDef)\s|<\/?|javascript:|data:|https?:)/imu.test(source);
}
