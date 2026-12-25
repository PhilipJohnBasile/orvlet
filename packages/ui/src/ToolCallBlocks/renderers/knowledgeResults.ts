// Pure parsing for the KnowledgeSearch tool card (specs/knowledge-collections.md, "Transcript
// card"). The runtime sends either the structured output (an object or its JSON) or the text it
// gives the model, so both shapes are read. Nothing here touches the file system.

export interface KnowledgeResultView {
  /** 1-based citation number, as the model cites it ([n]). */
  index: number;
  collection?: string;
  path: string;
  page?: number;
  startLine?: number;
  endLine?: number;
  heading?: string;
  snippet?: string;
}

export interface KnowledgeSearchView {
  query?: string;
  status?: "success" | "unavailable" | "failed";
  method?: "bm25" | "hybrid" | "vector";
  collections: string[];
  results: KnowledgeResultView[];
  error?: string;
  note?: string;
}

const SNIPPET_MAX_CHARS = 400;

export function isKnowledgeSearchToolName(toolName: string | null | undefined): boolean {
  return toolName?.trim().toLowerCase() === "knowledgesearch";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function clip(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  return collapsed.length > SNIPPET_MAX_CHARS ? `${collapsed.slice(0, SNIPPET_MAX_CHARS - 1)}…` : collapsed;
}

/** `page P, lines A–B`, `lines A–B` or `line A`; empty when nothing is known. */
export function formatKnowledgeLocation(result: Pick<KnowledgeResultView, "page" | "startLine" | "endLine">): string {
  const parts: string[] = [];
  if (result.page !== undefined) parts.push(`page ${result.page}`);
  if (result.startLine !== undefined) {
    const end = result.endLine ?? result.startLine;
    parts.push(end === result.startLine ? `line ${result.startLine}` : `lines ${result.startLine}–${end}`);
  }
  return parts.join(", ");
}

function parseStructured(value: Record<string, unknown>): KnowledgeSearchView | null {
  if (!Array.isArray(value.results)) return null;
  const results: KnowledgeResultView[] = [];
  for (const item of value.results) {
    if (!isRecord(item)) continue;
    const path = readString(item.path);
    if (!path) continue;
    const collection = readString(item.collection);
    const page = readNonNegativeInt(item.page);
    const startLine = readNonNegativeInt(item.startLine);
    const endLine = readNonNegativeInt(item.endLine);
    const heading = readString(item.heading);
    const snippet = clip(readString(item.text));
    results.push({
      index: results.length + 1,
      path,
      ...(collection ? { collection } : {}),
      ...(page !== undefined ? { page } : {}),
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
      ...(heading ? { heading } : {}),
      ...(snippet ? { snippet } : {}),
    });
  }
  const status = value.status === "success" || value.status === "unavailable" || value.status === "failed"
    ? value.status
    : undefined;
  const method = value.method === "bm25" || value.method === "hybrid" ? value.method : undefined;
  const collections = Array.isArray(value.collections)
    ? value.collections
        .map((collection) => (isRecord(collection) ? readString(collection.name) : undefined))
        .filter((name): name is string => name !== undefined)
    : [];
  const query = readString(value.query);
  const error = readString(value.error);
  const note = readString(value.note);
  return {
    ...(query ? { query } : {}),
    ...(status ? { status } : {}),
    ...(method ? { method } : {}),
    collections,
    results,
    ...(error ? { error } : {}),
    ...(note ? { note } : {}),
  };
}

const CITATION_LINE = /^\[(\d+)\] (.+?), (?:page (\d+), )?lines? (\d+)(?:–(\d+))? \((.*)\)$/;

/** The model-visible text: `[n] <path>, page P, lines A–B (<collection> › <heading>)` + snippet. */
function parseModelText(text: string): KnowledgeSearchView | null {
  const header = /^Knowledge search for "([\s\S]*?)" in (.+?) \((keyword and semantic|keyword) ranking\)/m.exec(text);
  const failure = /^KnowledgeSearch (is unavailable|failed): (.*)$/m.exec(text);
  const lines = text.split("\n");
  const results: KnowledgeResultView[] = [];
  let current: { view: KnowledgeResultView; body: string[] } | null = null;
  const flush = () => {
    if (!current) return;
    const snippet = clip(current.body.join("\n"));
    results.push({ ...current.view, ...(snippet ? { snippet } : {}) });
    current = null;
  };
  for (const line of lines) {
    const match = CITATION_LINE.exec(line);
    if (match) {
      flush();
      const [collection, heading] = (match[6] ?? "").split(" › ");
      const startLine = Number(match[4]);
      current = {
        view: {
          index: Number(match[1]),
          path: match[2]!,
          ...(match[3] ? { page: Number(match[3]) } : {}),
          startLine,
          endLine: match[5] ? Number(match[5]) : startLine,
          ...(collection?.trim() ? { collection: collection.trim() } : {}),
          ...(heading?.trim() ? { heading: heading.trim() } : {}),
        },
        body: [],
      };
      continue;
    }
    if (line.startsWith("</untrusted-web-content")) {
      flush();
      continue;
    }
    current?.body.push(line);
  }
  flush();
  if (!header && !failure && results.length === 0) return null;
  return {
    ...(header?.[1] ? { query: header[1] } : {}),
    ...(failure ? { status: failure[1] === "failed" ? "failed" as const : "unavailable" as const, error: failure[2] } : {}),
    ...(header ? { status: "success" as const, method: header[3] === "keyword" ? "bm25" as const : "hybrid" as const } : {}),
    collections: header?.[2] ? header[2].split(", ") : [],
    results,
  };
}

/** Parses a KnowledgeSearch tool output (structured output, its JSON, or model-facing text). */
export function parseKnowledgeSearchOutput(input: unknown, output: unknown): KnowledgeSearchView | null {
  const inputQuery = isRecord(input) ? readString(input.query) : undefined;
  let view: KnowledgeSearchView | null = null;
  if (isRecord(output)) {
    view = parseStructured(output);
  } else if (typeof output === "string") {
    const trimmed = output.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (isRecord(parsed)) view = parseStructured(parsed);
      } catch {
        view = null;
      }
    }
    view ??= parseModelText(trimmed);
  }
  if (!view) return inputQuery ? { query: inputQuery, collections: [], results: [] } : null;
  return view.query || !inputQuery ? view : { ...view, query: inputQuery };
}
