// The PDF beside a .tex source (specs/file-editor.md, "Live TeX preview", row 1792). It shows the
// newest PDF that compiled, with the compile status and diagnostics; a failed compile leaves the PDF
// and the draft as they were.
import { Suspense, lazy } from "react";
import { AlertTriangleIcon, LoaderIcon, RefreshCwIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import type { TexPreviewState } from "./texPreviewState.js";

const PdfViewer = lazy(() => import("@/components/ui/pdf-viewer.js").then((module) => ({ default: module.PdfViewer })));

export function texPreviewStatusText(state: TexPreviewState): string {
  switch (state.status) {
    case "idle":
      return "Waiting for the first compile";
    case "compiling":
      return state.pdf ? "Recompiling… showing the last good PDF" : "Compiling…";
    case "ok": {
      const seconds = state.durationMs !== null ? ` in ${(state.durationMs / 1000).toFixed(1)} s` : "";
      return `PDF up to date (${state.engine ?? "TeX"}${seconds})`;
    }
    case "failed":
      return state.pdf ? "Compile failed. Showing the last good PDF; your edits are kept." : "Compile failed.";
    case "no-engine":
      return "No TeX engine installed";
    case "unavailable":
      return "TeX preview unavailable";
  }
}

export function TexPdfPane({ state, onRecompile, fileName }: { state: TexPreviewState; onRecompile: () => void; fileName: string }) {
  const errors = state.diagnostics.filter((diagnostic) => diagnostic.severity === "error");
  const shown = state.diagnostics.slice(0, 6);
  return (
    <aside
      className="flex min-h-0 w-[45%] min-w-64 shrink-0 flex-col border-l border-border bg-background"
      data-testid="file-editor-tex-preview"
      aria-label={`PDF preview of ${fileName}`}
    >
      <div className="flex shrink-0 items-center gap-1.5 border-b border-border px-2 py-1 text-ui-sm" data-testid="tex-preview-status" data-status={state.status}>
        {state.status === "compiling" ? <LoaderIcon className="size-3.5 animate-spin" aria-hidden /> : null}
        {state.status === "failed" || state.status === "no-engine" ? <AlertTriangleIcon className="size-3.5 text-warning" aria-hidden /> : null}
        <span className="min-w-0 flex-1 truncate" title={texPreviewStatusText(state)}>
          {texPreviewStatusText(state)}
          {state.stale && state.status !== "failed" ? " (stale)" : ""}
        </span>
        <Button type="button" size="icon-sm" variant="ghost" aria-label="Recompile" title="Recompile" onClick={onRecompile} data-testid="tex-preview-recompile">
          <RefreshCwIcon />
        </Button>
      </div>
      {state.message ? (
        <p className="shrink-0 border-b border-border px-2 py-1 text-ui-sm text-foreground-subtle" data-testid="tex-preview-message">
          {state.message}
        </p>
      ) : null}
      {shown.length > 0 ? (
        <ul className="max-h-32 shrink-0 overflow-auto border-b border-border px-2 py-1 text-ui-sm" data-testid="tex-preview-diagnostics">
          {shown.map((diagnostic, index) => (
            <li key={index} className={diagnostic.severity === "error" ? "text-destructive" : "text-foreground-subtle"}>
              {diagnostic.line !== undefined ? `Line ${diagnostic.line}: ` : ""}
              {diagnostic.message}
            </li>
          ))}
          {state.diagnostics.length > shown.length ? <li className="text-foreground-subtle">and {state.diagnostics.length - shown.length} more</li> : null}
        </ul>
      ) : null}
      {state.status === "failed" && errors.length === 0 && state.logTail ? (
        <pre className="max-h-32 shrink-0 overflow-auto border-b border-border px-2 py-1 font-mono text-ui-xs text-foreground-subtle" data-testid="tex-preview-log">
          {state.logTail.slice(-1500)}
        </pre>
      ) : null}
      <div className="min-h-0 flex-1 overflow-auto" data-testid="tex-preview-pdf">
        {state.pdf ? (
          <Suspense fallback={<p className="p-3 text-ui-sm text-foreground-subtle">Loading the PDF viewer…</p>}>
            <PdfViewer source={state.pdf} className="h-full" />
          </Suspense>
        ) : (
          <p className="p-3 text-ui-sm text-foreground-subtle">The PDF appears here after the first successful compile.</p>
        )}
      </div>
    </aside>
  );
}
