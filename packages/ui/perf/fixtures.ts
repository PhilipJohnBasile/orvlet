// Deterministic fixtures for the render profiling harness (specs/render-profiling-harness.md).
export const FIXTURE_SEED = 20261029;
export const FINAL_SENTENCE = "End of the profiling fixture.";

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ["render", "stream", "token", "layout", "commit", "frame", "buffer", "window", "scroll", "state", "queue", "cache"];

/** The same Markdown for the same (seed, sections): headings, lists, a table, fenced code and inline math. */
export function buildMarkdown(sections: number, seed = FIXTURE_SEED): string {
  const next = mulberry32(seed);
  const word = () => WORDS[Math.floor(next() * WORDS.length)];
  const sentence = () => Array.from({ length: 8 + Math.floor(next() * 8) }, word).join(" ");
  const blocks: string[] = [];
  for (let i = 0; i < sections; i += 1) {
    blocks.push(`## Section ${i + 1}: ${word()} ${word()}`);
    blocks.push(`${sentence()}. Inline math $x_${i} = ${i + 1}^2$ and \`${word()}()\` stay in the line.`);
    blocks.push([0, 1, 2].map((n) => `- ${sentence()} (${n})`).join("\n"));
    blocks.push(`| key | value |\n| --- | --- |\n| ${word()} | ${Math.floor(next() * 1000)} |\n| ${word()} | ${Math.floor(next() * 1000)} |`);
    blocks.push("```ts\n" + `const ${word()}${i} = (${word()}: number) => ${word()} + ${i};\nexport default ${word()}${i};\n` + "```");
  }
  blocks.push(FINAL_SENTENCE);
  return blocks.join("\n\n");
}

/** Fixed-size chunks (by characters) so every run commits the same sequence of prefixes. */
export function chunkPrefixes(text: string, chunkChars: number): string[] {
  const prefixes: string[] = [];
  for (let end = chunkChars; end < text.length; end += chunkChars) prefixes.push(text.slice(0, end));
  prefixes.push(text);
  return prefixes;
}

export const RESIZE_SEQUENCE: ReadonlyArray<readonly [number, number]> = [
  [960, 720], [720, 720], [480, 640], [480, 400], [720, 560], [1100, 800], [640, 800], [960, 720],
];

export interface FixtureRow {
  rowId: number;
  turnId: string;
  kind: string;
  createdAt: number;
  revision: number;
  [key: string]: unknown;
}

/** Header + assistant text rows for one turn. */
export function turnRows(index: number, text: string, running: boolean): FixtureRow[] {
  const turnId = `turn-${index}`;
  const base = { turnId, createdAt: index + 1, revision: 1 };
  return [
    { ...base, rowId: index * 2 + 1, kind: "turnHeader", origin: "userInput", state: running ? "running" : "completedSuccess", startedAt: index + 1 },
    { ...base, rowId: index * 2 + 2, kind: "assistantText", assistantResponseId: `answer-${index}`, text, state: running ? "streaming" : "complete" },
  ];
}
