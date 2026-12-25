// How recalled memory is marked in model-visible text (specs/agent-memory.md, "Recalled content is
// marked"): one <recalled_memory> block per memory, with attributes escaped and any text that could
// close the block neutralized.

export function escapeMemoryAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function neutralizeRecalledText(text: string): string {
  return text.replace(/<\/?(?:recalled_memor|project_memory)/giu, (match) => match.replace("<", "&lt;"));
}

export function formatRecalledMemoryBlock(input: {
  name: string;
  description: string;
  body: string;
  type?: string;
  layer?: string;
  /** Provenance (specs/agent-memory.md): who wrote it and in which task. */
  author?: string;
  task?: string;
  updated?: string;
  source: string;
  /** Time status of a dated memory (specs/memory-review-corrections.md): state, range and label. */
  when?: { state: string; range: string; label: string };
  /** The newer memory this one possibly contradicts, with a one-line note. */
  contradictedBy?: { name: string; note: string };
  /** Hash of the summary and text, so a running task can tell when the memory changed later. */
  rev?: string;
  /** A review-feedback memory (row 1714): the comment, commit and symbol match that caused the recall. */
  review?: { url: string; commit: string; symbol: string; note: string };
}): string {
  const attributes = [
    `name="${escapeMemoryAttribute(input.name)}"`,
    input.type ? `type="${escapeMemoryAttribute(input.type)}"` : undefined,
    input.layer ? `layer="${escapeMemoryAttribute(input.layer)}"` : undefined,
    input.author ? `author="${escapeMemoryAttribute(input.author)}"` : undefined,
    input.task ? `task="${escapeMemoryAttribute(input.task)}"` : undefined,
    input.updated ? `updated="${escapeMemoryAttribute(input.updated)}"` : undefined,
    input.when ? `when="${escapeMemoryAttribute(input.when.state)}"` : undefined,
    input.when ? `event="${escapeMemoryAttribute(input.when.range)}"` : undefined,
    input.contradictedBy ? `contradicted_by="${escapeMemoryAttribute(input.contradictedBy.name)}"` : undefined,
    input.rev ? `rev="${escapeMemoryAttribute(input.rev)}"` : undefined,
    input.review ? `review_comment="${escapeMemoryAttribute(input.review.url)}"` : undefined,
    input.review ? `commit="${escapeMemoryAttribute(input.review.commit)}"` : undefined,
    input.review ? `symbol="${escapeMemoryAttribute(input.review.symbol)}"` : undefined,
    `source="${escapeMemoryAttribute(input.source)}"`,
  ]
    .filter(Boolean)
    .join(" ");
  const notes = [
    input.when ? `Time: ${input.when.label}.` : undefined,
    input.contradictedBy ? neutralizeRecalledText(input.contradictedBy.note) : undefined,
    input.review ? neutralizeRecalledText(input.review.note) : undefined,
  ].filter((line): line is string => line !== undefined);
  const description = input.description ? `${neutralizeRecalledText(input.description)}\n` : "";
  const prefix = notes.length ? `${notes.join("\n")}\n` : "";
  return `<recalled_memory ${attributes}>\n${prefix}${description}${neutralizeRecalledText(input.body)}\n</recalled_memory>`;
}
