// External sound-effect adapter (specs/sound-timeline.md "External contract"). One user-selected
// endpoint, one request per job, no automatic retry, no credential persisted.
import { z } from "zod";
import { SOUND_EXTERNAL_CONTRACT } from "@orvlet/shared/sound-routes";

const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
const MAX_CAPABILITY_BYTES = 64 * 1024;

const capabilitiesSchema = z
  .object({
    contract: z.literal(SOUND_EXTERNAL_CONTRACT),
    maxDurationSeconds: z.number().finite().positive(),
    loop: z.boolean(),
    sampleRate: z.number().int().positive(),
    costPerSecondUsd: z.number().finite().min(0),
    billingScope: z.string().min(1).max(200),
  })
  .passthrough();
export type SoundExternalCapabilities = z.infer<typeof capabilitiesSchema>;

export class SoundExternalError extends Error {
  constructor(
    message: string,
    readonly kind: "refused" | "failed" | "canceled",
  ) {
    super(message);
  }
}

export function normalizeEndpoint(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SoundExternalError(`"${raw}" is not a URL.`, "refused");
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new SoundExternalError("The endpoint must use https:, or http: on a loopback address.", "refused");
  }
  if (url.username || url.password) throw new SoundExternalError("Put credentials in --api-key-env, not in the URL.", "refused");
  url.search = "";
  url.hash = "";
  return url;
}

function endpointUrl(base: URL, path: string): string {
  return `${base.toString().replace(/\/+$/u, "")}${path}`;
}

function headers(apiKey: string | undefined, extra: Record<string, string> = {}): Record<string, string> {
  return { ...extra, ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) };
}

async function readBounded(response: Response, limit: number, signal: AbortSignal): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  for (;;) {
    if (signal.aborted) throw new SoundExternalError("The request was canceled.", "canceled");
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new SoundExternalError(`The response is larger than ${limit} bytes.`, "failed");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export interface ExternalContext {
  endpoint: URL;
  apiKey?: string;
  fetchImpl: typeof fetch;
  signal: AbortSignal;
  timeoutMs: number;
}

function withTimeout(context: ExternalContext): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), context.timeoutMs);
  const onAbort = () => controller.abort(context.signal.reason);
  if (context.signal.aborted) onAbort();
  else context.signal.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer);
      context.signal.removeEventListener("abort", onAbort);
    },
  };
}

function classify(error: unknown, context: ExternalContext): SoundExternalError {
  if (error instanceof SoundExternalError) return error;
  if (context.signal.aborted) return new SoundExternalError("The request was canceled.", "canceled");
  return new SoundExternalError(`The endpoint request failed: ${error instanceof Error ? error.message : String(error)}`, "failed");
}

export async function fetchCapabilities(context: ExternalContext): Promise<SoundExternalCapabilities> {
  const guard = withTimeout(context);
  try {
    const response = await context.fetchImpl(endpointUrl(context.endpoint, "/v1/capabilities"), { headers: headers(context.apiKey, { accept: "application/json" }), signal: guard.signal, redirect: "error" });
    if (!response.ok) throw new SoundExternalError(`The endpoint's capabilities request returned HTTP ${response.status}.`, "failed");
    const body = await readBounded(response, MAX_CAPABILITY_BYTES, guard.signal);
    const parsed = capabilitiesSchema.safeParse(JSON.parse(new TextDecoder().decode(body)));
    if (!parsed.success) throw new SoundExternalError(`The endpoint does not declare ${SOUND_EXTERNAL_CONTRACT} capabilities: ${parsed.error.issues[0]?.message ?? "invalid"}.`, "failed");
    return parsed.data;
  } catch (error) {
    throw classify(error, context);
  } finally {
    guard.clear();
  }
}

export interface ExternalGenerateResult {
  wav: Uint8Array;
  chargedCostUsd: number | null;
  requestId: string | null;
}

export async function generateExternal(
  context: ExternalContext,
  body: { prompt: string; durationSeconds: number; loop: boolean; seed?: number },
): Promise<ExternalGenerateResult> {
  const guard = withTimeout(context);
  try {
    const response = await context.fetchImpl(endpointUrl(context.endpoint, "/v1/generate"), {
      method: "POST",
      headers: headers(context.apiKey, { "content-type": "application/json", accept: "audio/wav" }),
      body: JSON.stringify(body),
      signal: guard.signal,
      redirect: "error",
    });
    if (!response.ok) throw new SoundExternalError(`The endpoint returned HTTP ${response.status}; no clip was added.`, "failed");
    const type = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
    if (type !== "audio/wav" && type !== "audio/x-wav" && type !== "audio/wave") {
      throw new SoundExternalError(`The endpoint returned content type "${type || "none"}", not audio/wav; no clip was added.`, "failed");
    }
    const cost = Number(response.headers.get("x-cost-usd"));
    const wav = await readBounded(response, MAX_RESPONSE_BYTES, guard.signal);
    return { wav, chargedCostUsd: response.headers.has("x-cost-usd") && Number.isFinite(cost) && cost >= 0 ? cost : null, requestId: response.headers.get("x-request-id") };
  } catch (error) {
    throw classify(error, context);
  } finally {
    guard.clear();
  }
}
