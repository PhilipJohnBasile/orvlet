/**
 * The files of a published Orvlet Engine benchmark receipt (specs/publishing.md, "Benchmark
 * receipt"). Pure: the receipt's numbers and settings, without its local file path.
 */
import { describeOrvletEngineBenchmark, type OrvletEngineBenchmarkReceipt } from "./orvlet-engine-runtime.js";
import type { PublishFileInput, PublishSubject } from "./publishing.js";

function base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  if (typeof btoa === "function") {
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  }
  return Buffer.from(bytes).toString("base64");
}

/** Whether a model id looks like a file path rather than a catalog id. */
function looksLikePath(id: string): boolean {
  return (
    /^(?:[/\\]|~(?:$|[/\\])|[A-Za-z]:(?:$|[/\\])|\.{1,2}(?:$|[/\\]))/u.test(id) || // absolute, UNC, home, drive, ./ ../
    /^file:/iu.test(id) || // file: URL in any case
    id.includes("\\") || // Windows separators never occur in catalog ids
    id.split("/").includes("..") // a relative path that climbs out
  );
}

/**
 * A model id as published. Engine ids are catalog ids (`orvlet/…`, Hugging Face repositories,
 * `lmstudio/…`, `library/<folder>/…`), never file paths; an id that nevertheless looks like a path
 * (absolute, UNC, `~`, a drive letter, a `file:` URL in any case, backslashes, or a relative path
 * with `.`/`..` segments) is reduced to its last component.
 */
export function publishableModelId(id: string): string {
  const trimmed = id.trim();
  if (!looksLikePath(trimmed)) return trimmed;
  const last = trimmed
    .replace(/^file:/iu, "")
    .split(/[/\\]/u)
    .filter((part) => part && part !== "." && part !== ".." && part !== "~" && !/^[A-Za-z]:$/u.test(part))
    .at(-1);
  return last ? `local model ${last}` : "local model";
}

function pick<T extends object, K extends keyof T>(value: T, keys: readonly K[]): Pick<T, K> {
  const picked = {} as Pick<T, K>;
  for (const key of keys) if (value[key] !== undefined) picked[key] = value[key];
  return picked;
}

/** A receipt as published: the receipt type, never with `receiptPath` or unknown fields. */
type PublishedReceipt = OrvletEngineBenchmarkReceipt;

/**
 * The receipt as published: only the fields the receipt format defines (fields a newer engine adds
 * are left out until they are reviewed), without `receiptPath` (a path on this Mac), model ids
 * made safe.
 */
export function publishableBenchmarkReceipt(receipt: OrvletEngineBenchmarkReceipt): PublishedReceipt {
  const model = pick(receipt.model, ["id", "format", "weightsBytes", "contextTokens", "kvBits", "draftModel", "draftTokens"]);
  return {
    object: receipt.object,
    version: receipt.version,
    createdAt: receipt.createdAt,
    machine: pick(receipt.machine, ["chip", "memoryBytes", "osVersion"]),
    model: {
      ...model,
      id: publishableModelId(model.id),
      ...(model.draftModel ? { draftModel: publishableModelId(model.draftModel) } : {}),
    },
    settings: pick(receipt.settings, ["promptTokens", "maxTokens", "runs", "temperature", "followUp"]),
    runs: receipt.runs.map((run) =>
      pick(run, ["promptTokens", "cachedTokens", "outputTokens", "timeToFirstTokenMs", "promptTokensPerSecond", "generationTokensPerSecond", "durationMs", "followUp"]),
    ),
    summary: pick(receipt.summary, [
      "medianTimeToFirstTokenMs",
      "medianPromptTokensPerSecond",
      "medianGenerationTokensPerSecond",
      "medianFollowUpTimeToFirstTokenMs",
      "medianFollowUpCachedTokens",
    ]),
    ...(receipt.draftAcceptance !== undefined ? { draftAcceptance: receipt.draftAcceptance } : {}),
  } as PublishedReceipt;
}

export function benchmarkPublishSubject(receipt: OrvletEngineBenchmarkReceipt): PublishSubject {
  return { type: "benchmark", model: publishableModelId(receipt.model.id), createdAt: receipt.createdAt };
}

export function benchmarkPublishTitle(receipt: OrvletEngineBenchmarkReceipt): string {
  return `Orvlet Engine benchmark: ${publishableModelId(receipt.model.id)}`;
}

export function benchmarkSummaryMarkdown(original: OrvletEngineBenchmarkReceipt): string {
  const receipt = publishableBenchmarkReceipt(original);
  const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
  return [
    `# ${benchmarkPublishTitle(receipt)}`,
    "",
    `${describeOrvletEngineBenchmark(receipt)}.`,
    "",
    "| | |",
    "| --- | --- |",
    `| Model | ${receipt.model.id} (${receipt.model.format}, ${gib(receipt.model.weightsBytes)}) |`,
    `| Context | ${receipt.model.contextTokens.toLocaleString("en-US")} tokens, ${receipt.model.kvBits}-bit KV cache |`,
    ...(receipt.model.draftModel ? [`| Draft model | ${receipt.model.draftModel} (${receipt.model.draftTokens ?? "?"} tokens) |`] : []),
    `| Mac | ${receipt.machine.chip}, ${gib(receipt.machine.memoryBytes)}, macOS ${receipt.machine.osVersion} |`,
    `| Orvlet Engine | ${receipt.version} |`,
    `| Measured | ${receipt.createdAt} |`,
    "",
    "Numbers only; the benchmark prompt and answers are not part of the receipt.",
    "",
  ].join("\n");
}

/** `benchmark.json` (the entry) and `benchmark.md`. */
export function benchmarkPublishFiles(receipt: OrvletEngineBenchmarkReceipt): PublishFileInput[] {
  return [
    { path: "benchmark.json", dataBase64: base64(`${JSON.stringify(publishableBenchmarkReceipt(receipt), null, 2)}\n`) },
    { path: "benchmark.md", dataBase64: base64(benchmarkSummaryMarkdown(receipt)) },
  ];
}
