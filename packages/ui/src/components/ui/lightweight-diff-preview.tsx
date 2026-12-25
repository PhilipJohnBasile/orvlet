import { useMemo, type CSSProperties, type HTMLAttributes, type ReactNode } from "react";
import { cn } from "@/components/lib/utils.js";
import { intralineRangesForLines, type IntralineRange } from "@/lib/intralineDiff.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  getPatchPreviewLineContent,
  parseTruncatedMarkerOmittedLineCount,
} from "@/lib/patchDiffPreview.js";
import type { CodePreviewSettings } from "@/store/index.js";

export type LightweightDiffLineKind = "added" | "removed" | "context";

export interface LightweightDiffLineParts {
  content: string;
  kind: LightweightDiffLineKind;
  marker: string;
  raw: string;
}

type LightweightDiffLineStyles = {
  gutterStyle?: CSSProperties;
  lineNumberClassName: string;
  rowStyle?: CSSProperties;
};

export interface LightweightDiffPreviewProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  "children"
> {
  codePreviewSettings: Pick<
    CodePreviewSettings,
    "fontSizePx" | "showLineNumbers" | "wrapLongLines"
  >;
  lines: readonly string[];
  renderLineContent?: (line: LightweightDiffLineParts, index: number) => ReactNode;
}

export function getLightweightDiffLineParts(line: string): LightweightDiffLineParts {
  if (line.startsWith("+")) {
    return {
      content: getPatchPreviewLineContent(line),
      kind: "added",
      marker: "+",
      raw: line,
    };
  }

  if (line.startsWith("-")) {
    return {
      content: getPatchPreviewLineContent(line),
      kind: "removed",
      marker: "-",
      raw: line,
    };
  }

  if (line.startsWith(" ")) {
    return {
      content: getPatchPreviewLineContent(line),
      kind: "context",
      marker: " ",
      raw: line,
    };
  }

  return {
    content: getPatchPreviewLineContent(line),
    kind: "context",
    marker: "",
    raw: line,
  };
}

function getLightweightDiffLineStyles(kind: LightweightDiffLineKind): LightweightDiffLineStyles {
  if (kind === "added") {
    return {
      lineNumberClassName: "text-diff-added",
      rowStyle: {
        backgroundColor: "color-mix(in srgb, var(--color-diff-added) 14%, transparent)",
        boxShadow: "inset 3px 0 0 var(--color-diff-added)",
      },
      gutterStyle: {
        backgroundColor: "color-mix(in srgb, var(--color-diff-added) 18%, var(--color-background))",
        boxShadow: "inset 3px 0 0 var(--color-diff-added)",
        color: "var(--color-diff-added)",
      },
    };
  }

  if (kind === "removed") {
    return {
      lineNumberClassName: "text-diff-removed",
      rowStyle: {
        backgroundColor: "color-mix(in srgb, var(--color-diff-removed) 14%, transparent)",
        boxShadow: "inset 3px 0 0 var(--color-diff-removed)",
      },
      gutterStyle: {
        backgroundColor:
          "color-mix(in srgb, var(--color-diff-removed) 18%, var(--color-background))",
        boxShadow: "inset 3px 0 0 var(--color-diff-removed)",
        color: "var(--color-diff-removed)",
      },
    };
  }

  return {
    lineNumberClassName: "text-foreground-subtlest",
    gutterStyle: {
      backgroundColor: "var(--color-background)",
    },
  };
}

function renderWithIntralineHighlights(content: string, ranges: readonly IntralineRange[] | undefined): ReactNode {
  if (!ranges || ranges.length === 0) return content || " ";
  const parts: ReactNode[] = [];
  let cursor = 0;
  ranges.forEach((range, i) => {
    if (range.start > cursor) parts.push(content.slice(cursor, range.start));
    parts.push(
      <mark
        className="rounded-[2px] bg-transparent text-inherit underline decoration-2 underline-offset-2"
        data-diff-word-change
        key={i}
        style={{ backgroundColor: "color-mix(in srgb, currentColor 22%, transparent)" }}
      >
        {content.slice(range.start, range.end)}
      </mark>,
    );
    cursor = range.end;
  });
  if (cursor < content.length) parts.push(content.slice(cursor));
  return parts;
}

export function LightweightDiffPreview({
  className,
  codePreviewSettings,
  lines,
  renderLineContent,
  ...props
}: LightweightDiffPreviewProps) {
  const { intl } = useOrvletIntl();
  const intralineRanges = useMemo(() => intralineRangesForLines(lines), [lines]);

  return (
    <div
      className={cn("w-full min-w-0 overflow-auto bg-background", className)}
      data-lightweight-diff-preview
      {...props}
    >
      <div
        className={cn(
          "min-w-full font-mono leading-relaxed text-foreground",
          !codePreviewSettings.wrapLongLines && "w-max",
        )}
        data-lightweight-diff-scroll-content
        style={{ fontSize: codePreviewSettings.fontSizePx }}
      >
        {lines.map((line, index) => {
          const omittedLineCount = parseTruncatedMarkerOmittedLineCount(line);

          if (omittedLineCount !== null) {
            return (
              <div className="px-3 py-1 text-foreground-subtle" key={index}>
                {intl.formatMessage(
                  { id: "diff.preview.truncatedLines" },
                  { count: String(omittedLineCount) },
                )}
              </div>
            );
          }

          const lineParts = getLightweightDiffLineParts(line);
          const lineStyles = getLightweightDiffLineStyles(lineParts.kind);

          return (
            <div className="flex min-w-full w-full" key={index} style={lineStyles.rowStyle} data-diff-line-kind={lineParts.kind}>
              {/* Calculate the inner scrolling max-content width without line wrapping.
              If each line is w-max, when horizontally scrolling to the right, the short line's background ends early, producing a black broken layer. */}
              {codePreviewSettings.showLineNumbers ? (
                <span
                  aria-hidden="true"
                  className={cn(
                    "sticky left-0 z-[1] w-12 shrink-0 select-none border-r border-border px-2 text-right tabular-nums",
                    lineStyles.lineNumberClassName,
                  )}
                  style={lineStyles.gutterStyle}
                >
                  {index + 1}
                </span>
              ) : null}
              <code
                className={cn(
                  "block flex-1 px-3",
                  codePreviewSettings.wrapLongLines
                    ? "whitespace-pre-wrap break-words"
                    : "whitespace-pre",
                )}
              >
                {/* The lightweight diff renders additions using only line background, status bar, and line number color, consistent with the full DiffViewer;
                it must not display unified diff protocol markers such as `+/-/The Space` as code content. */}
                {renderLineContent?.(lineParts, index) ??
                  renderWithIntralineHighlights(lineParts.content, intralineRanges.get(index))}
              </code>
            </div>
          );
        })}
      </div>
    </div>
  );
}
