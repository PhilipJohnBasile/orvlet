// Ties a declared local weights file to the model server that actually answers the experiment
// (specs/trace-evaluation-experiments.md, "Model weights"). Only a provider on this Mac (loopback
// base URL) is asked, once, with a short timeout and no retry; nothing else is contacted.
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const TIMEOUT_MS = 5_000;

export type ServedWeights =
  | { ok: true; servedFile: string; source: string }
  | { ok: false; reason: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

async function getJson(url: string, fetchImpl: typeof fetch): Promise<unknown> {
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error" });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

/** Absolute file paths a llama.cpp-style or OpenAI-compatible server reports for its loaded model. */
export function servedPathCandidates(props: unknown, models: unknown): { path: string; source: string }[] {
  const found: { path: string; source: string }[] = [];
  const add = (value: unknown, source: string) => {
    if (typeof value === "string" && isAbsolute(value)) found.push({ path: value, source });
  };
  if (isRecord(props)) add(props.model_path, "/props model_path");
  if (isRecord(models)) {
    for (const entry of Array.isArray(models.data) ? models.data : []) {
      if (isRecord(entry)) add(entry.id, "/models data[].id");
    }
    for (const entry of Array.isArray(models.models) ? models.models : []) {
      if (isRecord(entry)) {
        add(entry.model, "/models models[].model");
        add(entry.name, "/models models[].name");
      }
    }
  }
  return found;
}

const canonical = (path: string) => realpath(path).catch(() => null);

/**
 * Confirms that the server behind `baseUrl` reports `weightsFile` as its loaded model. A server
 * that reports no model file, reports another file, or is not on this Mac fails the check.
 */
export async function confirmServedWeights(input: {
  baseUrl: string | undefined;
  weightsFile: string;
  fetchImpl?: typeof fetch;
}): Promise<ServedWeights> {
  let url: URL;
  try {
    url = new URL(input.baseUrl ?? "");
  } catch {
    return { ok: false, reason: "the provider has no base URL" };
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) return { ok: false, reason: `the provider ${url.origin} is not on this Mac` };
  const fetchImpl = input.fetchImpl ?? fetch;
  const base = url.href.replace(/\/+$/u, "");
  const [props, models] = await Promise.all([getJson(`${url.origin}/props`, fetchImpl), getJson(`${base}/models`, fetchImpl)]);
  const candidates = servedPathCandidates(props, models);
  if (candidates.length === 0) return { ok: false, reason: `the server at ${url.origin} does not report which model file it serves` };
  const declared = await canonical(input.weightsFile);
  if (declared === null) return { ok: false, reason: `the weights file ${input.weightsFile} could not be read` };
  for (const candidate of candidates) {
    if ((await canonical(candidate.path)) === declared) return { ok: true, servedFile: declared, source: candidate.source };
  }
  return { ok: false, reason: `the server at ${url.origin} serves ${[...new Set(candidates.map((entry) => entry.path))].join(", ")}, not ${input.weightsFile}` };
}
