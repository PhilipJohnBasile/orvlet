import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, rm } from "node:fs/promises";

/**
 * The `openai-fine-tuning` REST flavor (specs/external-training-jobs-row-1562.md). Every call goes to
 * the profile's base URL only, carries the credential in one Authorization header, never follows a
 * redirect and is never retried here.
 */
export interface ProviderContext {
  readonly baseURL: string;
  readonly secret: string;
  readonly fetch: typeof fetch;
  readonly signal?: AbortSignal;
}

export type RemoteStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "unknown";

export interface RemoteJob {
  readonly id: string;
  readonly rawStatus: string;
  readonly status: RemoteStatus;
  readonly trainedTokens?: number;
  readonly fineTunedModel?: string;
  readonly trainingFile?: string;
  readonly errorMessage?: string;
  readonly errorCode?: string;
}

/** The provider answered with a definite HTTP error. */
export class ProviderHttpError extends Error {
  constructor(readonly status: number, readonly code: string | undefined, message: string) {
    super(message);
    this.name = "ProviderHttpError";
  }
}
/** The request may or may not have reached the provider (network failure, malformed answer). */
export class ProviderAmbiguousError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderAmbiguousError";
  }
}

const MAX_JSON_BYTES = 2 * 1024 * 1024;

function endpoint(context: ProviderContext, path: string): string {
  return `${context.baseURL.replace(/\/+$/u, "")}${path}`;
}

async function send(context: ProviderContext, method: string, path: string, body?: BodyInit, json = false): Promise<Response> {
  let response: Response;
  try {
    response = await context.fetch(endpoint(context, path), {
      method,
      redirect: "manual",
      headers: { authorization: `Bearer ${context.secret}`, accept: "application/json", ...(json ? { "content-type": "application/json" } : {}) },
      ...(body === undefined ? {} : { body }),
      ...(context.signal ? { signal: context.signal } : {}),
    });
  } catch (error) {
    throw new ProviderAmbiguousError(error instanceof Error ? error.message : "The request failed.");
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new ProviderHttpError(response.status, "redirect", "The provider answered with a redirect, which Orvlet does not follow.");
  }
  return response;
}

async function readJSON(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (text.length > MAX_JSON_BYTES) throw new ProviderAmbiguousError("The provider's answer was too large.");
  let value: unknown;
  try {
    value = text.length ? JSON.parse(text) : {};
  } catch {
    if (!response.ok) return {};
    throw new ProviderAmbiguousError("The provider's answer was not JSON.");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    if (!response.ok) return {};
    throw new ProviderAmbiguousError("The provider's answer had an unexpected shape.");
  }
  return value as Record<string, unknown>;
}

async function checked(response: Response): Promise<Record<string, unknown>> {
  const body = await readJSON(response);
  if (response.ok) return body;
  const error = typeof body.error === "object" && body.error !== null ? (body.error as Record<string, unknown>) : {};
  const message = typeof error.message === "string" ? error.message : typeof body.message === "string" ? body.message : `HTTP ${response.status}`;
  const code = typeof error.code === "string" ? error.code : typeof error.type === "string" ? error.type : undefined;
  throw new ProviderHttpError(response.status, code, message.slice(0, 400));
}

/** A provider job ID ends up in URL paths, so only a conservative ID is accepted ('.' and '..' never are). */
const SAFE_PROVIDER_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;

const str = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 && value.length <= 512 ? value : undefined);

export function mapRemoteStatus(raw: string): RemoteStatus {
  switch (raw) {
    case "validating_files":
    case "queued":
    case "pending":
      return "queued";
    case "running":
      return "running";
    case "succeeded":
      return "succeeded";
    case "failed":
      return "failed";
    case "cancelled":
    case "canceled":
      return "cancelled";
    default:
      return "unknown";
  }
}

export function parseRemoteJob(body: Record<string, unknown>): RemoteJob {
  const id = str(body.id);
  if (id !== undefined && !SAFE_PROVIDER_ID.test(id)) throw new ProviderAmbiguousError("The provider's job ID is not a plain identifier, so Orvlet will not put it in a request path.");
  const rawStatus = str(body.status);
  if (!id || !rawStatus) throw new ProviderAmbiguousError("The provider's job record has no ID or status.");
  const error = typeof body.error === "object" && body.error !== null ? (body.error as Record<string, unknown>) : undefined;
  const tokens = typeof body.trained_tokens === "number" && Number.isFinite(body.trained_tokens) && body.trained_tokens >= 0 ? Math.floor(body.trained_tokens) : undefined;
  const fineTuned = str(body.fine_tuned_model);
  const trainingFile = str(body.training_file);
  const errorMessage = error ? str(error.message) : undefined;
  const errorCode = error ? str(error.code) : undefined;
  return {
    id,
    rawStatus,
    status: mapRemoteStatus(rawStatus),
    ...(tokens !== undefined ? { trainedTokens: tokens } : {}),
    ...(fineTuned ? { fineTunedModel: fineTuned } : {}),
    ...(trainingFile ? { trainingFile } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    ...(errorCode ? { errorCode } : {}),
  };
}

export async function uploadTrainingFile(context: ProviderContext, fileName: string, bytes: Buffer): Promise<string> {
  const form = new FormData();
  form.set("purpose", "fine-tune");
  form.set("file", new Blob([new Uint8Array(bytes)], { type: "application/jsonl" }), fileName);
  const body = await checked(await send(context, "POST", "/files", form));
  const id = str(body.id);
  if (!id) throw new ProviderAmbiguousError("The provider did not return a file ID.");
  return id;
}

export async function createFineTuningJob(
  context: ProviderContext,
  request: { readonly fileId: string; readonly model: string; readonly epochs: number; readonly suffix: string },
): Promise<RemoteJob> {
  const payload = JSON.stringify({
    training_file: request.fileId,
    model: request.model,
    suffix: request.suffix,
    hyperparameters: { n_epochs: request.epochs },
  });
  return parseRemoteJob(await checked(await send(context, "POST", "/fine_tuning/jobs", payload, true)));
}

export async function getFineTuningJob(context: ProviderContext, jobId: string): Promise<RemoteJob> {
  return parseRemoteJob(await checked(await send(context, "GET", `/fine_tuning/jobs/${encodeURIComponent(jobId)}`)));
}

export async function cancelFineTuningJob(context: ProviderContext, jobId: string): Promise<void> {
  await checked(await send(context, "POST", `/fine_tuning/jobs/${encodeURIComponent(jobId)}/cancel`, "{}", true));
}

export async function listFineTuningJobs(context: ProviderContext): Promise<readonly RemoteJob[]> {
  const body = await checked(await send(context, "GET", "/fine_tuning/jobs?limit=100"));
  if (!Array.isArray(body.data)) throw new ProviderAmbiguousError("The provider's job list has no data array.");
  return body.data.slice(0, 100).flatMap((entry) => {
    try {
      return [parseRemoteJob(entry as Record<string, unknown>)];
    } catch {
      return [];
    }
  });
}

/** Streams an artifact into `stagingPath`, enforcing `maxBytes`; returns its size and SHA-256. */
export async function downloadProviderArtifact(
  context: ProviderContext,
  path: string,
  maxBytes: number,
  stagingPath: string,
): Promise<{ readonly bytes: number; readonly sha256: string }> {
  const response = await send(context, "GET", path);
  if (!response.ok) {
    await checked(response);
    throw new ProviderHttpError(response.status, undefined, `HTTP ${response.status}`);
  }
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("The artifact is larger than the profile's byte cap.");
  }
  if (!response.body) throw new ProviderAmbiguousError("The artifact download had no body.");
  const hash = createHash("sha256");
  let bytes = 0;
  const handle = await open(stagingPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("The artifact is larger than the profile's byte cap.");
      }
      hash.update(value);
      await handle.write(value);
    }
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await rm(stagingPath, { force: true });
    throw error;
  }
  await handle.close();
  return { bytes, sha256: hash.digest("hex") };
}

/**
 * Structural safetensors validation: an 8-byte little-endian header length, a JSON header and tensor
 * data ranges that tile the remaining bytes exactly. Returns the tensor count.
 */
export async function validateSafetensorsFile(path: string): Promise<number> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size < 10) throw new Error("The artifact is not a safetensors file.");
    const prefix = Buffer.alloc(8);
    await handle.read(prefix, 0, 8, 0);
    const headerLength = prefix.readBigUInt64LE(0);
    if (headerLength < 2n || headerLength > 100n * 1024n * 1024n || headerLength > BigInt(info.size - 8)) {
      throw new Error("The artifact has an invalid safetensors header length.");
    }
    const header = Buffer.alloc(Number(headerLength));
    await handle.read(header, 0, header.length, 8);
    let parsed: unknown;
    try {
      parsed = JSON.parse(header.toString("utf8"));
    } catch {
      throw new Error("The artifact's safetensors header is not JSON.");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("The artifact's safetensors header is malformed.");
    const dataLength = info.size - 8 - Number(headerLength);
    const ranges: Array<[number, number]> = [];
    for (const [name, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (name === "__metadata__") continue;
      const tensor = entry as { dtype?: unknown; shape?: unknown; data_offsets?: unknown };
      const offsets = tensor?.data_offsets;
      if (
        typeof tensor?.dtype !== "string" ||
        !Array.isArray(tensor.shape) ||
        !tensor.shape.every((dimension) => Number.isInteger(dimension) && dimension >= 0) ||
        !Array.isArray(offsets) ||
        offsets.length !== 2 ||
        !offsets.every((value) => Number.isInteger(value) && value >= 0) ||
        offsets[0] > offsets[1]
      ) {
        throw new Error(`The artifact's tensor "${name.slice(0, 80)}" is malformed.`);
      }
      ranges.push([offsets[0] as number, offsets[1] as number]);
    }
    if (ranges.length === 0) throw new Error("The artifact contains no tensors.");
    ranges.sort((left, right) => left[0] - right[0]);
    let cursor = 0;
    for (const [start, end] of ranges) {
      if (start !== cursor) throw new Error("The artifact's tensor ranges overlap or leave gaps.");
      cursor = end;
    }
    if (cursor !== dataLength) throw new Error("The artifact's tensor data does not match its file size.");
    return ranges.length;
  } finally {
    await handle.close();
  }
}
