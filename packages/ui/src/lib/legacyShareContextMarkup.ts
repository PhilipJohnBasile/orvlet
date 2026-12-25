/**
 * Reader for historic persisted prompt text.
 *
 * Earlier builds appended a `# orvlet-share-context` block carrying a hosted share URL to the end of a
 * user prompt. Nothing produces that block any more, and the reference it carried has no consumer, so
 * this module only removes the block when rendering already-stored messages; it never emits or
 * interprets the URL. Without it, reopened old sessions would show the raw block as plain text.
 */
const SHARE_CONTEXT_BLOCK_PATTERN = /(?:\n\n)?# orvlet-share-context:\n```orvlet-share-context\n[\s\S]*?\n```\s*$/u;

export function stripLegacyShareContextMarkup(text: string): string {
  const match = text.match(SHARE_CONTEXT_BLOCK_PATTERN);
  return match?.index === undefined ? text : text.slice(0, match.index).trimEnd();
}
