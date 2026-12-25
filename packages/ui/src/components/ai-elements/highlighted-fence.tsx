// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// A chat code fence highlighted off the main thread (specs/highlight-pipeline.md): tokens come from the
// highlight worker (in-thread fallback, bounded cache) through `highlightCode`. While the fence streams,
// the last highlighted lines stay and the newly streamed tail shows as plain text.
import { useEffect, useRef, useState } from "react";
import type { ThemedToken } from "@orvlet/shared/native-syntax";
import { splitStreamedHighlight } from "@/lib/highlightCache.js";
import type { CodeHighlightTheme } from "@/lib/orvletShikiTheme.js";
import { highlightCode, type TokenizedCode } from "@/lib/shikiHighlighter.js";
import { cn } from "@/components/lib/utils.js";

export const HIGHLIGHTED_FENCE_MAX_CHARS = 200_000;
/** Streamed chunks arrive every few milliseconds; highlight at most this often. */
export const HIGHLIGHTED_FENCE_DEBOUNCE_MS = 120;

interface Highlighted {
  code: string;
  value: TokenizedCode;
}

function renderTokens(tokens: readonly ThemedToken[]) {
  return tokens.map((token, index) => (
    <span key={index} style={token.color && token.color !== "inherit" ? { color: token.color } : undefined}>
      {token.content}
    </span>
  ));
}

export function HighlightedFence({
  code,
  language,
  theme,
  wrapLongLines,
  fontSizePx,
  className,
}: {
  code: string;
  language: string;
  theme?: CodeHighlightTheme;
  wrapLongLines: boolean;
  fontSizePx: number;
  className?: string;
}) {
  const [highlighted, setHighlighted] = useState<Highlighted | null>(null);
  const requested = useRef(0);

  useEffect(() => {
    if (!code || code.length > HIGHLIGHTED_FENCE_MAX_CHARS) return undefined;
    const ticket = ++requested.current;
    const timer = setTimeout(() => {
      const apply = (value: TokenizedCode) => {
        if (ticket === requested.current) setHighlighted({ code, value });
      };
      const now = highlightCode(code, language, theme, apply);
      if (now) apply(now);
    }, HIGHLIGHTED_FENCE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [code, language, theme]);

  const exact = highlighted && highlighted.code === code ? highlighted : null;
  const partial = !exact && highlighted ? splitStreamedHighlight(highlighted.code, code) : null;
  const lines = exact ? exact.value.tokens : partial && partial.highlightedLines > 0 ? highlighted!.value.tokens.slice(0, partial.highlightedLines) : [];
  const tail = exact ? "" : partial ? partial.plainTail : code;

  return (
    <pre
      data-testid="highlighted-fence"
      data-highlighted={exact ? "true" : "false"}
      className={cn("m-0 overflow-auto bg-transparent px-2 font-mono", wrapLongLines ? "whitespace-pre-wrap break-words" : "whitespace-pre", className)}
      style={{ fontSize: fontSizePx, lineHeight: 1.5 }}
    >
      <code>
        {lines.map((line, index) => (
          <div key={index}>{line.length > 0 ? renderTokens(line) : "​"}</div>
        ))}
        {tail ? <span data-testid="highlighted-fence-tail">{tail}</span> : null}
      </code>
    </pre>
  );
}
