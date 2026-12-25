import { useMemo, useState } from "react";
import { BarChart3Icon, CodeIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import type { Theme } from "@/useTheme.js";
import { proposeChartSource } from "./autoVisualize.js";
import { ChartBlock } from "./ChartBlock.js";
import { SvgExportActions, type ExportableSvg } from "./SvgExportActions.js";

const MAX_SCANNED_CHARS = 512 * 1024;

/** Text of a tool output (a string, `{ text }` or MCP text blocks). */
export function toolOutputText(output: unknown): string | null {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    const texts = output
      .map((block) => (typeof block === "object" && block !== null && typeof (block as { text?: unknown }).text === "string" ? (block as { text: string }).text : null))
      .filter((text): text is string => text !== null);
    return texts.length ? texts.join("\n") : null;
  }
  if (typeof output === "object" && output !== null && typeof (output as { text?: unknown }).text === "string") {
    return (output as { text: string }).text;
  }
  return null;
}

/**
 * "Visualize" for tabular or numeric data (specs/inline-visualization.md): nothing renders until the
 * user presses it; the proposal comes from local heuristics, never from a model call.
 */
export function VisualizeDataAction({ text, theme, className }: { text: string | null; theme?: Theme; className?: string }) {
  const [open, setOpen] = useState(false);
  const [showSpec, setShowSpec] = useState(false);
  const [exportable, setExportable] = useState<ExportableSvg | null>(null);
  const proposal = useMemo(
    () => (text && text.length <= MAX_SCANNED_CHARS ? proposeChartSource(text) : null),
    [text],
  );
  if (!proposal) return null;
  if (!open) {
    return (
      <div className={className}>
        <Button size="xs" variant="ghost" data-testid="visualize-data" onClick={() => setOpen(true)}>
          <BarChart3Icon className="size-3.5" />
          Visualize
        </Button>
      </div>
    );
  }
  return (
    <div className={className} data-testid="visualize-data-panel">
      <div className="overflow-hidden rounded-xl border border-border">
        <div className="flex items-center justify-between gap-2 px-3 py-1.5 text-ui-sm text-foreground-subtle">
          <span>Chart proposed from the data (no model call)</span>
          <div className="-my-1 -mr-1 flex items-center gap-1">
            <SvgExportActions exportable={exportable} fallbackName="chart" />
            <Button size="xs" variant="ghost" onClick={() => setShowSpec((value) => !value)}>
              <CodeIcon className="size-3.5" />
              {showSpec ? "Hide spec" : "Show spec"}
            </Button>
            <Button size="icon-md" variant="ghost" aria-label="Hide chart" onClick={() => setOpen(false)}>
              <XIcon className="size-3.5" />
            </Button>
          </div>
        </div>
        <ChartBlock source={proposal} theme={theme} onExportableChange={setExportable} />
        {showSpec ? (
          <pre className="m-0 max-h-60 overflow-auto border-t border-border bg-card p-3 font-mono text-ui-sm text-foreground" data-testid="visualize-spec">
            {"```vega-lite\n"}
            {proposal}
            {"\n```"}
          </pre>
        ) : null}
      </div>
    </div>
  );
}
