// Live preview of an SVG file's draft in the file editor (specs/file-editor.md, "SVG preview"). The
// draft is shown through an <img> with a data URL, so scripts, external references and event
// handlers inside the SVG never run or load.
import { useMemo } from "react";

export const SVG_PREVIEW_MAX_CHARS = 2 * 1024 * 1024;

export function isSvgFileName(fileName: string): boolean {
  return /\.svg$/iu.test(fileName);
}

export function svgPreviewUrl(text: string): string | null {
  if (text.length > SVG_PREVIEW_MAX_CHARS || !/<svg[\s>]/iu.test(text)) return null;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`;
}

export function SvgDraftPreview({ text, fileName }: { text: string; fileName: string }) {
  const url = useMemo(() => svgPreviewUrl(text), [text]);
  return (
    <div
      className="flex max-h-[40%] min-h-24 shrink-0 items-center justify-center overflow-auto border-t border-border bg-[repeating-conic-gradient(var(--color-surface)_0%_25%,transparent_0%_50%)] bg-[length:16px_16px] p-3"
      data-testid="file-editor-svg-preview"
      aria-label={`Preview of ${fileName}`}
    >
      {url ? (
        <img src={url} alt={`Preview of ${fileName}`} className="max-h-full max-w-full" />
      ) : (
        <span className="text-ui-sm text-foreground-subtle">The draft is not an SVG image that can be previewed.</span>
      )}
    </div>
  );
}
