// PNG and PDF export of a design prototype (specs/design-mode.md, row 2896b). Pure and browser-safe: scale and size
// validation, file names, and a check that the bytes about to be saved really are a PNG or a PDF.

export const DESIGN_EXPORT_SCALES = [1, 2, 3] as const;
export type DesignExportScale = (typeof DESIGN_EXPORT_SCALES)[number];
/** The guarded save channel rejects payloads above this size. */
export const DESIGN_EXPORT_MAX_BYTES = 2 * 1024 * 1024;

export function isDesignExportScale(value: unknown): value is DesignExportScale {
  return value === 1 || value === 2 || value === 3;
}

export function designExportBaseName(path: string): string {
  const base = (path.split(/[\\/]/).pop() ?? "design").replace(/\.html?$/iu, "").replace(/[^\p{L}\p{N} ._-]+/gu, "-").trim().slice(0, 80);
  return base || "design";
}

export function designPngName(path: string, scale: DesignExportScale): string {
  return `${designExportBaseName(path)}${scale === 1 ? "" : `@${scale}x`}.png`;
}

export function designPdfName(path: string): string {
  return `${designExportBaseName(path)}.pdf`;
}

export function designPngSize(width: number, height: number, scale: DesignExportScale): { width: number; height: number } {
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** Page size in inches for printToPDF: one page matching the device frame (CSS px are 96 per inch). */
export function designPdfPageSize(width: number, height: number): { width: number; height: number } {
  return { width: Math.max(1, width) / 96, height: Math.max(1, height) / 96 };
}

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

function startsWith(bytes: Uint8Array, magic: number[]): boolean {
  return bytes.length > magic.length && magic.every((byte, index) => bytes[index] === byte);
}

export type DesignExportKind = "png" | "pdf";

/** Returns a problem message, or null when the bytes are admissible for saving. */
export function checkDesignExportBytes(kind: DesignExportKind, bytes: Uint8Array): string | null {
  if (!startsWith(bytes, kind === "png" ? PNG_MAGIC : PDF_MAGIC)) return kind === "png" ? "The capture is not a PNG image." : "The print output is not a PDF.";
  if (bytes.byteLength > DESIGN_EXPORT_MAX_BYTES) return `The ${kind.toUpperCase()} is larger than 2 MB${kind === "png" ? "; try a smaller scale" : ""}.`;
  return null;
}
