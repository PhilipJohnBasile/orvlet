import { validateTrainingDataset } from "./dataset.js";
import { DATASET_ROW_BYTES, type DatasetMapping } from "./preparation.js";

function field(row: Record<string, unknown>, name: string): unknown {
  if (!Object.hasOwn(row, name)) throw new Error(`Missing column ${name}.`);
  return row[name];
}
function text(row: Record<string, unknown>, name: string): string {
  const value = field(row, name);
  if (typeof value !== "string") throw new Error(`Column ${name} must contain text.`);
  return value;
}
function structured(row: Record<string, unknown>, name: string): unknown {
  const value = field(row, name);
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { throw new Error(`Column ${name} must contain a JSON array.`); }
}
export function mapDatasetRow(row: Record<string, unknown>, mapping: DatasetMapping): Record<string, unknown> {
  let mapped: Record<string, unknown>;
  const context = "context" in mapping && mapping.context ? text(row, mapping.context) : "";
  if (mapping.format === "text") mapped = { text: text(row, mapping.text) };
  else if (mapping.format === "chat") {
    const messages = structured(row, mapping.messages);
    if (!Array.isArray(messages)) throw new Error("Messages must be an array.");
    mapped = { messages: [...(context ? [{ role: "system", content: context }] : []), ...messages], ...(mapping.tools ? { tools: structured(row, mapping.tools) } : {}) };
  } else {
    const prompt = `${context ? `${context}\n\n` : ""}${text(row, mapping.prompt)}`;
    mapped = mapping.format === "completions" ? { prompt, completion: text(row, mapping.completion) }
      : { prompt, chosen: text(row, mapping.chosen), rejected: text(row, mapping.rejected) };
  }
  const serialized = JSON.stringify(mapped);
  if (new TextEncoder().encode(serialized).byteLength > DATASET_ROW_BYTES) throw new Error("Mapped row exceeds 1 MiB.");
  const checked = validateTrainingDataset(serialized);
  if (!checked.ok) throw new Error(checked.errors[0]?.message ?? "Invalid training row.");
  return mapped;
}

/** Answer-independent identity: conservative duplicate detection across independent splits. */
export function normalizedTrainingInput(row: Record<string, unknown>): string {
  const normalize = (value: string) => value.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
  if (Array.isArray(row.messages)) return JSON.stringify(row.messages
    .filter((message) => message.role !== "assistant")
    .map((message) => [message.role, normalize(message.content)]));
  return normalize(String(row.prompt ?? row.text));
}
