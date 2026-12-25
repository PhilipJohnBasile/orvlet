// Which in-app preview an attachment gets (row 2392). Images, video and PDF have long had their own viewers;
// audio plays in the dialog and text-like documents show their text. Anything else (Office files, archives,
// binaries) has no in-app preview and stays a plain chip.
export type AttachmentPreviewKind = "image" | "video" | "pdf" | "audio" | "text";

const TEXT_EXTENSIONS = new Set([
  "txt", "md", "markdown", "csv", "tsv", "json", "jsonl", "yaml", "yml", "toml", "xml", "html", "htm", "log", "ini", "conf",
  "rtf", "tex", "srt", "vtt", "ts", "tsx", "js", "jsx", "mjs", "py", "rb", "go", "rs", "swift", "java", "c", "h", "cpp", "sh", "sql",
]);
const TEXT_APPLICATION_TYPES = new Set([
  "application/json", "application/xml", "application/yaml", "application/x-yaml", "application/toml", "application/x-ndjson",
  "application/javascript", "application/x-sh", "application/sql", "application/rtf", "application/x-tex",
]);

function extensionOf(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return dot < 0 ? "" : filename.slice(dot + 1).toLowerCase();
}

export function attachmentPreviewKind(mediaType: string, filename = ""): AttachmentPreviewKind | undefined {
  const type = mediaType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("video/")) return "video";
  if (type === "application/pdf") return "pdf";
  if (type.startsWith("audio/")) return "audio";
  if (type.startsWith("text/") || TEXT_APPLICATION_TYPES.has(type) || type.endsWith("+json") || type.endsWith("+xml")) return "text";
  if ((type === "" || type === "application/octet-stream") && TEXT_EXTENSIONS.has(extensionOf(filename))) return "text";
  return undefined;
}

/** Kinds opened by the generic preview dialog (audio and text); image, video and PDF keep their own entries. */
export function isDialogPreviewKind(kind: AttachmentPreviewKind | undefined): kind is "audio" | "text" {
  return kind === "audio" || kind === "text";
}

export const TEXT_PREVIEW_MAX_BYTES = 256 * 1024;

/** The first bytes of a text attachment as text, and whether the rest was left out. */
export function textPreviewFromBytes(bytes: Uint8Array): { text: string; truncated: boolean } {
  const truncated = bytes.length > TEXT_PREVIEW_MAX_BYTES;
  const slice = truncated ? bytes.subarray(0, TEXT_PREVIEW_MAX_BYTES) : bytes;
  return { text: new TextDecoder("utf-8", { fatal: false }).decode(slice), truncated };
}
