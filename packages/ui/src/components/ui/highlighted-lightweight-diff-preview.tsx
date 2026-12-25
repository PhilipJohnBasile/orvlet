import { useEffect, useMemo, useState, type HTMLAttributes, type ReactNode } from "react";
import { intralineRangesForLines, type IntralineRange } from "@/lib/intralineDiff.js";
import type { BundledTheme, ThemedToken } from "@orvlet/shared/native-syntax";
import {
  getLightweightDiffLineParts,
  LightweightDiffPreview,
} from "@/components/ui/lightweight-diff-preview.js";
import {
  highlightCode,
  shouldUseSyntaxHighlighting,
  type TokenizedCode,
} from "@/lib/shikiHighlighter.js";
import { logger } from "@/logger.js";
import type { CodePreviewSettings } from "@/store/index.js";

const HIGHLIGHTED_LIGHTWEIGHT_DIFF_MAX_CHARS = 120_000;

export function getHighlightedLightweightDiffLine(line: string) {
  const lineParts = getLightweightDiffLineParts(line);
  return {
    code: lineParts.content,
    marker: lineParts.marker,
  };
}

export function buildHighlightedLightweightDiffCode(lines: readonly string[]): string {
  return lines.map((line) => getHighlightedLightweightDiffLine(line).code).join("\n");
}

function useHighlightedLightweightDiffTokens({
  code,
  language,
  path,
  theme,
}: {
  code: string;
  language: string;
  path?: string;
  theme: BundledTheme;
}) {
  const [tokenizedCode, setTokenizedCode] = useState<{
    code: string;
    language: string;
    path: string | undefined;
    theme: BundledTheme;
    value: TokenizedCode;
  } | null>(null);

  useEffect(() => {
    setTokenizedCode(null);

    if (!code || code.length > HIGHLIGHTED_LIGHTWEIGHT_DIFF_MAX_CHARS) {
      return;
    }

    const shouldHighlight = shouldUseSyntaxHighlighting(language);
    const startedAt = Date.now();
    let cancelled = false;

    if (shouldHighlight) {
      logger.debug("[HighlightedLightweightDiffPreview] Starting the Exodus diff high brightness", {
        chars: code.length,
        language,
        path,
        theme,
      });
    }

    const tokenized = highlightCode(code, language, theme, (result) => {
      if (cancelled) {
        return;
      }

      if (shouldHighlight) {
        logger.debug("[HighlightedLightweightDiffPreview] asynchronous diff The bright finish", {
          durationMs: Date.now() - startedAt,
          language,
          path,
          theme,
        });
      }

      setTokenizedCode({ code, language, path, theme, value: result });
    });

    if (tokenized) {
      setTokenizedCode({ code, language, path, theme, value: tokenized });
    }

    return () => {
      cancelled = true;
    };
  }, [code, language, path, theme]);

  // A new masked projection must be safe in its first commit, before passive cleanup runs.
  return tokenizedCode && tokenizedCode.code === code && tokenizedCode.language === language &&
    tokenizedCode.path === path && tokenizedCode.theme === theme
    ? tokenizedCode.value
    : null;
}

/** Splits token text at intraline change ranges so changed words get a mark, keeping each token's color. */
function renderTokensWithIntraline(tokens: readonly ThemedToken[], ranges: readonly IntralineRange[]) {
  const nodes: ReactNode[] = [];
  let offset = 0;
  tokens.forEach((token, tokenIndex) => {
    const end = offset + token.content.length;
    let cursor = offset;
    for (const range of ranges) {
      const start = Math.max(range.start, cursor);
      const stop = Math.min(range.end, end);
      if (start >= stop) continue;
      if (start > cursor) nodes.push(<span key={`${tokenIndex}:${cursor}`} style={token.color ? { color: token.color } : undefined}>{token.content.slice(cursor - offset, start - offset)}</span>);
      nodes.push(
        <mark className="rounded-[2px] bg-transparent text-inherit underline decoration-2 underline-offset-2" data-diff-word-change key={`${tokenIndex}:m:${start}`} style={{ backgroundColor: "color-mix(in srgb, currentColor 22%, transparent)", color: token.color }}>
          {token.content.slice(start - offset, stop - offset)}
        </mark>,
      );
      cursor = stop;
    }
    if (cursor < end) nodes.push(<span key={`${tokenIndex}:${cursor}:e`} style={token.color ? { color: token.color } : undefined}>{token.content.slice(cursor - offset)}</span>);
    offset = end;
  });
  return nodes;
}

function renderHighlightedLightweightDiffTokens(tokens: readonly ThemedToken[] | undefined, ranges?: readonly IntralineRange[]) {
  if (!tokens || tokens.length === 0) {
    return null;
  }

  return tokens.map((token, index) => (
    <span
      key={`${index}:${token.content}`}
      style={token.color ? { color: token.color } : undefined}
    >
      {token.content}
    </span>
  ));
}

function HighlightedLightweightDiffCodeLine({
  code,
  tokens,
  ranges,
}: {
  code: string;
  tokens?: readonly ThemedToken[];
  ranges?: readonly IntralineRange[];
}) {
  const tokenNodes = tokens && ranges && ranges.length > 0 ? renderTokensWithIntraline(tokens, ranges) : renderHighlightedLightweightDiffTokens(tokens);

  return <>{tokenNodes ?? (code || " ")}</>;
}

export interface HighlightedLightweightDiffPreviewProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  "children"
> {
  codePreviewSettings: Pick<
    CodePreviewSettings,
    "fontSizePx" | "showLineNumbers" | "wrapLongLines"
  >;
  language: string;
  lines: readonly string[];
  path?: string;
  theme: BundledTheme;
}

export function HighlightedLightweightDiffPreview({
  codePreviewSettings,
  language,
  lines,
  path,
  theme,
  ...props
}: HighlightedLightweightDiffPreviewProps) {
  const highlightCodeText = useMemo(() => buildHighlightedLightweightDiffCode(lines), [lines]);
  const tokenizedCode = useHighlightedLightweightDiffTokens({
    code: highlightCodeText,
    language,
    path,
    theme,
  });
  const intralineRanges = useMemo(() => intralineRangesForLines(lines), [lines]);

  return (
    <LightweightDiffPreview
      codePreviewSettings={codePreviewSettings}
      data-lightweight-diff-highlight-language={language}
      data-lightweight-diff-highlight-theme={theme}
      data-lightweight-diff-highlighted={tokenizedCode ? "true" : "false"}
      lines={lines}
      renderLineContent={(line, index) => (
        <HighlightedLightweightDiffCodeLine
          code={line.content}
          ranges={intralineRanges.get(index)}
          tokens={tokenizedCode?.tokens[index]}
        />
      )}
      {...props}
    />
  );
}
