// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The one line of a Mermaid failure worth showing (row 2174). Mermaid's parse errors are
// multi-line dumps ("Parse error on line 2:" followed by the offending source, a caret ruler
// and the expected-token list); the chat shows the first line so a broken diagram says what is
// wrong without flooding the transcript.

const MAX_ERROR_LINE_LENGTH = 160;

/** First non-empty line of a Mermaid error message, trimmed and capped; empty when there is none. */
export function firstMermaidErrorLine(message: string): string {
  const firstLine = message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) {
    return "";
  }
  const withoutPrefix = firstLine.replace(/^Error:\s*/i, "");
  return withoutPrefix.length > MAX_ERROR_LINE_LENGTH
    ? `${withoutPrefix.slice(0, MAX_ERROR_LINE_LENGTH - 1)}…`
    : withoutPrefix;
}
