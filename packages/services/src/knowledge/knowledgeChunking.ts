// Chunking for knowledge collections (specs/knowledge-collections.md, "Chunking"). Pure: text in,
// chunks with 1-based inclusive line spans (and the PDF page) out.

/** Bumped whenever the rules below change; older indexes are re-chunked on the next run. */
export const KNOWLEDGE_CHUNKING_VERSION = 1;
export const KNOWLEDGE_CHUNK_MAX_CHARS = 1_600;
const SOFT_MIN_CHARS = 800;
const OVERLAP_LINES = 2;

export interface KnowledgeTextChunk {
  text: string;
  startLine: number;
  endLine: number;
  heading?: string;
  page?: number;
}

interface Piece {
  text: string;
  line: number;
  heading?: string;
  blank: boolean;
}

const MARKDOWN_HEADING = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/u;
const FENCE = /^ {0,3}(```|~~~)/u;

export function isMarkdownPath(path: string): boolean {
  return /\.(md|markdown|mdx)$/iu.test(path);
}

function toPieces(text: string, markdown: boolean): Piece[] {
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  if (lines.length > 0 && lines.at(-1) === "") lines.pop();
  const pieces: Piece[] = [];
  let inFence = false;
  lines.forEach((line, index) => {
    const lineNumber = index + 1;
    let heading: string | undefined;
    if (markdown) {
      if (FENCE.test(line)) inFence = !inFence;
      else if (!inFence) heading = MARKDOWN_HEADING.exec(line)?.[2];
    }
    if (line.length <= KNOWLEDGE_CHUNK_MAX_CHARS) {
      pieces.push({ text: line, line: lineNumber, blank: line.trim() === "", ...(heading ? { heading } : {}) });
      return;
    }
    // A very long line (minified code, a paragraph without breaks) is cut into pieces that all
    // carry its line number.
    for (let start = 0; start < line.length; start += KNOWLEDGE_CHUNK_MAX_CHARS) {
      pieces.push({ text: line.slice(start, start + KNOWLEDGE_CHUNK_MAX_CHARS), line: lineNumber, blank: false });
    }
  });
  return pieces;
}

function lengthOf(pieces: readonly Piece[]): number {
  return pieces.reduce((total, piece) => total + piece.text.length + 1, 0);
}

/**
 * Splits text into chunks of whole lines of at most {@link KNOWLEDGE_CHUNK_MAX_CHARS} characters,
 * preferring to end before a blank line or Markdown heading once a chunk holds 800 characters.
 * A chunk cut only for size repeats the last two lines of the previous chunk.
 */
export function chunkText(
  text: string,
  options: { markdown?: boolean; page?: number } = {},
): KnowledgeTextChunk[] {
  const pieces = toPieces(text, options.markdown === true);
  const chunks: KnowledgeTextChunk[] = [];
  let current: Piece[] = [];
  let currentHeading: string | undefined;
  let chunkHeading: string | undefined;

  const flush = (): void => {
    while (current.length > 0 && current.at(-1)!.blank) current.pop();
    if (current.length === 0) return;
    const body = current.map((piece) => piece.text).join("\n");
    if (body.trim() !== "") {
      chunks.push({
        text: body,
        startLine: current[0]!.line,
        endLine: current.at(-1)!.line,
        ...(chunkHeading ? { heading: chunkHeading } : {}),
        ...(options.page !== undefined ? { page: options.page } : {}),
      });
    }
    current = [];
  };

  for (const piece of pieces) {
    const boundary = piece.blank || piece.heading !== undefined;
    if (current.length > 0) {
      const currentLength = lengthOf(current);
      if (currentLength + piece.text.length + 1 > KNOWLEDGE_CHUNK_MAX_CHARS) {
        // Cut for size: keep a short overlap unless this piece already starts a new section.
        const overlap = boundary ? [] : current.slice(-OVERLAP_LINES).filter((candidate) => !candidate.blank);
        flush();
        if (overlap.length > 0 && lengthOf(overlap) + piece.text.length + 1 <= KNOWLEDGE_CHUNK_MAX_CHARS / 2) {
          current = overlap;
          chunkHeading = currentHeading;
        }
      } else if (boundary && currentLength >= SOFT_MIN_CHARS) {
        flush();
      }
    }
    if (piece.heading !== undefined) currentHeading = piece.heading;
    if (current.length === 0) {
      if (piece.blank) continue;
      chunkHeading = currentHeading;
    } else if (piece.heading !== undefined && current.every((earlier) => earlier.blank || earlier.heading !== undefined)) {
      // Headings before the first content line: the most specific one names the chunk.
      chunkHeading = piece.heading;
    }
    current.push(piece);
  }
  flush();
  return chunks;
}
