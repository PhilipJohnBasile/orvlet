import {
  canonicalArtifactManifestJson,
  type ArtifactManifestFile,
} from "@orvlet/shared/artifacts";

export function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function decodeText(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Version hash Main recomputes for a mount (same canonical manifest as the Host store). */
export async function computeArtifactVersionHash(
  entry: string,
  files: ReadonlyArray<{ path: string; data: Uint8Array }>,
): Promise<string> {
  const manifestFiles: ArtifactManifestFile[] = [];
  for (const file of files) {
    manifestFiles.push({ path: file.path, sha256: await sha256Hex(file.data), size: file.data.byteLength });
  }
  return sha256Hex(canonicalArtifactManifestJson({ entry, files: manifestFiles }));
}

/**
 * Static print document for Markdown and Mermaid artifacts: the sanitized rendering Orvlet already
 * shows, with no scripts (Main serves it with `script-src 'none'`).
 */
export function buildDerivedPrintDocument(title: string, bodyHtml: string): string {
  const safeTitle = title.replace(/[<>&"]/g, "");
  return [
    "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">",
    `<title>${safeTitle}</title>`,
    "<style>body{font:14px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;margin:32px;color:#111}",
    "pre,code{font-family:ui-monospace,Menlo,monospace;font-size:12px}pre{white-space:pre-wrap}",
    "img,svg{max-width:100%}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:4px 8px}",
    // KaTeX markup prints through its MathML, which Chromium renders natively (no KaTeX fonts in the mount).
    ".katex-html{display:none}.katex-display{display:block;text-align:center;margin:1em 0}",
    "button{display:none}</style></head><body>",
    bodyHtml,
    "</body></html>",
  ].join("");
}
