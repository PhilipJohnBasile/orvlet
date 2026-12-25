export type JsonlPreviewLimits = {
  inputBytes: number;
  rows: number;
  columns: number;
  cellBytes: number;
};
export type JsonlTablePreview = {
  columns: string[];
  rows: { line: number; cells: string[] }[];
  malformedLines: number[];
  truncatedRows: boolean;
  truncatedColumns: boolean;
  truncatedCells: number;
};
const defaults: JsonlPreviewLimits = {
  inputBytes: 1048576,
  rows: 200,
  columns: 32,
  cellBytes: 256,
};
const encoder = new TextEncoder();
/** Parse already-read bounded text without filesystem or provider operations. */
export function parseJsonlTablePreview(
  text: string,
  overrides: Partial<JsonlPreviewLimits> = {},
): JsonlTablePreview {
  const limits = { ...defaults, ...overrides };
  for (const value of Object.values(limits))
    if (!Number.isSafeInteger(value) || value < 1)
      throw new RangeError("Preview limits must be positive safe integers");
  if (text.length > limits.inputBytes || encoder.encode(text).length > limits.inputBytes)
    throw new RangeError("JSONL preview input exceeds the byte limit");
  const result: JsonlTablePreview = {
    columns: [],
    rows: [],
    malformedLines: [],
    truncatedRows: false,
    truncatedColumns: false,
    truncatedCells: 0,
  };
  const records: { line: number; value: Record<string, unknown> }[] = [];
  const names = new Set<string>();
  let processedLines = 0;
  for (const [offset, raw] of text.split(/\r?\n/u).entries()) {
    if (!raw.trim()) continue;
    if (processedLines >= limits.rows) {
      result.truncatedRows = true;
      break;
    }
    processedLines += 1;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      result.malformedLines.push(offset + 1);
      continue;
    }
    const pending: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
    while (pending.length) {
      const current = pending.pop()!;
      if (current.value !== null && typeof current.value === "object") {
        if (current.depth >= 64)
          throw new RangeError("JSONL preview nesting exceeds the depth limit");
        for (const child of Object.values(current.value))
          pending.push({ value: child, depth: current.depth + 1 });
      }
    }
    const object =
      value !== null && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : { Value: value };
    records.push({ line: offset + 1, value: object });
    for (const key of Object.keys(object)) {
      if (names.has(key)) continue;
      if (names.size >= limits.columns) {
        result.truncatedColumns = true;
        continue;
      }
      names.add(key);
      result.columns.push(key);
    }
  }
  const bound = (value: string): string => {
    if (encoder.encode(value).length <= limits.cellBytes) return value;
    result.truncatedCells += 1;
    let bytes = 0;
    let output = "";
    for (const point of value) {
      const size = encoder.encode(point).length;
      if (bytes + size > limits.cellBytes) break;
      output += point;
      bytes += size;
    }
    return output;
  };
  result.rows = records.map(({ line, value }) => ({
    line,
    cells: result.columns.map((key) => {
      if (!Object.hasOwn(value, key)) return "";
      const cell = value[key];
      return bound(typeof cell === "string" ? cell : (JSON.stringify(cell) ?? ""));
    }),
  }));
  result.columns = result.columns.map(bound);
  return result;
}
