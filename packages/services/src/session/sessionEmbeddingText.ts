// SearchSessions vectors use bounded, spread-out excerpts so long transcripts have more than a
// first-message representation while still fitting the shared local embedding request contract.
export const SESSION_EMBEDDING_TEXT_MAX_CHARS = 8_000;
const TITLE_MAX_CHARS = 1_000;
const EXCERPT_COUNT = 4;
const EXCERPT_SEPARATOR = "\n\n[...later in this session...]\n\n";

export function buildSessionEmbeddingText(title: string, transcript: string): string {
  const safeTitle = title.trim().slice(0, TITLE_MAX_CHARS);
  const body = transcript.trim();
  if (!body) return safeTitle.slice(0, SESSION_EMBEDDING_TEXT_MAX_CHARS);

  const titlePrefix = safeTitle ? `Task: ${safeTitle}\n\n` : "";
  const available = Math.max(0, SESSION_EMBEDDING_TEXT_MAX_CHARS - titlePrefix.length);
  if (body.length <= available) return `${titlePrefix}${body}`;
  if (available <= EXCERPT_COUNT) return `${titlePrefix}${body.slice(0, available)}`;

  const separatorBudget = EXCERPT_SEPARATOR.length * (EXCERPT_COUNT - 1);
  const excerptChars = Math.max(1, Math.floor((available - separatorBudget) / EXCERPT_COUNT));
  const lastStart = Math.max(0, body.length - excerptChars);
  const starts = Array.from({ length: EXCERPT_COUNT }, (_, index) =>
    Math.floor((lastStart * index) / (EXCERPT_COUNT - 1)),
  );
  const excerpts = starts.map((start) => body.slice(start, start + excerptChars));
  const sampledBody = excerpts.join(EXCERPT_SEPARATOR).slice(0, available);
  return `${titlePrefix}${sampledBody}`;
}
