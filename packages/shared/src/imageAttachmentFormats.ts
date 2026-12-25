// Image attachment formats (specs/image-attachment-formats.md, row 1938): PNG, JPEG, GIF and WebP are
// attached as images; any other image-like file gets one clear error instead of a broken attachment.

export const SUPPORTED_IMAGE_ATTACHMENT_FORMATS = [
  { label: "PNG", mime: "image/png", extensions: ["png"] },
  { label: "JPEG", mime: "image/jpeg", extensions: ["jpg", "jpeg"] },
  { label: "GIF", mime: "image/gif", extensions: ["gif"] },
  { label: "WebP", mime: "image/webp", extensions: ["webp"] },
] as const;

const UNSUPPORTED_IMAGE_FORMATS: ReadonlyArray<{ label: string; mimes: readonly string[]; extensions: readonly string[] }> = [
  { label: "SVG", mimes: ["image/svg+xml"], extensions: ["svg", "svgz"] },
  { label: "BMP", mimes: ["image/bmp", "image/x-ms-bmp"], extensions: ["bmp"] },
  { label: "TIFF", mimes: ["image/tiff"], extensions: ["tif", "tiff"] },
  { label: "HEIC", mimes: ["image/heic", "image/heif"], extensions: ["heic", "heif"] },
  { label: "AVIF", mimes: ["image/avif"], extensions: ["avif"] },
  { label: "ICO", mimes: ["image/x-icon", "image/vnd.microsoft.icon"], extensions: ["ico"] },
  { label: "JPEG XL", mimes: ["image/jxl"], extensions: ["jxl"] },
  { label: "Photoshop", mimes: ["image/vnd.adobe.photoshop"], extensions: ["psd"] },
];

/** Generic aliases some browsers, scanners and file pickers report for the supported formats. */
const IMAGE_MIME_ALIASES: Readonly<Record<string, string>> = {
  "image/jpg": "image/jpeg",
  "image/pjpeg": "image/jpeg",
  "image/x-png": "image/png",
  "image/x-citrix-png": "image/png",
  "image/x-citrix-jpeg": "image/jpeg",
};

export function supportedImageAttachmentMime(mimeType: string): string | undefined {
  const type = mimeType.split(";", 1)[0]?.trim().toLowerCase();
  const normalized = type === undefined ? type : (IMAGE_MIME_ALIASES[type] ?? type);
  return SUPPORTED_IMAGE_ATTACHMENT_FORMATS.find((format) => format.mime === normalized)?.mime;
}

/** The format label of an image-like file this product cannot send to a model, or undefined. */
export function unsupportedImageFormatLabel(input: { filename: string; mimeType?: string }): string | undefined {
  const type = input.mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const extension = input.filename.split(/[\\/]/u).pop()?.split(".").pop()?.toLowerCase() ?? "";
  const hasSupportedExtension = SUPPORTED_IMAGE_ATTACHMENT_FORMATS.some((format) => (format.extensions as readonly string[]).includes(extension));
  for (const format of UNSUPPORTED_IMAGE_FORMATS) {
    if (format.mimes.includes(type) || (!hasSupportedExtension && format.extensions.includes(extension))) return format.label;
  }
  // An unknown image/* type with no supported extension is still not one of the four.
  if (type.startsWith("image/") && !supportedImageAttachmentMime(type) && !hasSupportedExtension) {
    return type.slice("image/".length).toUpperCase() || "image";
  }
  return undefined;
}

/** One sentence for the composer and the model: why the file is not attached as an image, or undefined. */
export function imageAttachmentFormatProblem(input: { filename: string; mimeType?: string }): string | undefined {
  const label = unsupportedImageFormatLabel(input);
  if (!label) return undefined;
  return `${input.filename} is a ${label} image, which cannot be attached. Orvlet attaches PNG, JPEG, GIF and WebP images; convert the file to one of those and attach it again.`;
}
