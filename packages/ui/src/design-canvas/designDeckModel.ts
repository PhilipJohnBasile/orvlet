// Slide deck helpers of the design canvas (specs/design-canvas.md, "Slide deck tools", row 1855):
// slide titles, what is announced while presenting, and per-slide review comments. Pure.
import type { ReviewComment } from "@orvlet/shared";

/** A slide's title: its first Markdown heading, else its first line of text, else "Slide N". */
export function slideTitle(content: string, index: number): string {
  let fenced = false;
  let firstText: string | null = null;
  for (const raw of content.replace(/\r\n?/gu, "\n").split("\n")) {
    const line = raw.trim();
    if (/^(```|~~~)/u.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced || line.length === 0) continue;
    const heading = /^#{1,6}\s+(.+?)\s*#*$/u.exec(line);
    if (heading) return plain(heading[1]!);
    firstText ??= plain(line.replace(/^[-*+]\s+|^\d+[.)]\s+|^>\s?/u, ""));
  }
  return firstText && firstText.length > 0 ? firstText.slice(0, 80) : `Slide ${index + 1}`;
}

function plain(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/[*_`~]+/gu, "")
    .trim()
    .slice(0, 80);
}

/** The text a screen reader announces when a slide is shown: "Slide 3 of 8: Costs". */
export function slideAnnouncement(index: number, count: number, content: string): string {
  const title = slideTitle(content, index);
  return title === `Slide ${index + 1}` ? `Slide ${index + 1} of ${count}` : `Slide ${index + 1} of ${count}: ${title}`;
}

/** The quote stored with a slide comment, so the agent reads which slide it is about. */
export function slideCommentQuote(index: number, content: string): string {
  const title = slideTitle(content, index);
  const excerpt = content.replace(/\s+/gu, " ").trim().slice(0, 300);
  return `Slide ${index + 1}: ${title}\n${excerpt}`;
}

const SLIDE_QUOTE = /^Slide (\d+): /u;

/** The open and resolved comments the task holds for slide `index` (0-based) of the deck at `path`. */
export function slideCommentsFor(comments: readonly ReviewComment[], path: string, index: number): ReviewComment[] {
  return comments.filter((comment) => {
    if (comment.anchor.kind !== "artifact" || comment.anchor.path !== path) return false;
    const match = SLIDE_QUOTE.exec(comment.anchor.quote);
    return match !== null && Number(match[1]) === index + 1;
  });
}

/** Keyboard step in the thumbnail list: Up/Left and Down/Right move, Home/End jump. */
export function thumbnailKey(key: string, index: number, count: number): number | null {
  const last = Math.max(0, count - 1);
  switch (key) {
    case "ArrowUp":
    case "ArrowLeft":
      return Math.max(0, index - 1);
    case "ArrowDown":
    case "ArrowRight":
      return Math.min(last, index + 1);
    case "Home":
      return 0;
    case "End":
      return last;
    default:
      return null;
  }
}
