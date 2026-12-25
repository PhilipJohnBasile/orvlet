// Compaction marker sizes (specs/model-context-compaction.md, "Switching to a smaller model"; row 1648).

/** "18,020 → 1,240 tokens": a finished compaction's estimated size before and after. */
export function compactMarkerSizeText(tokensBefore: number, tokensAfter: number): string {
  const format = new Intl.NumberFormat("en-US");
  return `${format.format(Math.round(tokensBefore))} → ${format.format(Math.round(tokensAfter))} tokens`;
}
