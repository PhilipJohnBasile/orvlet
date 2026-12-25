// External route over a plain JSON-over-HTTP job API (specs/media-creation-jobs.md, "External HTTP
// adapter"): POST /jobs, GET /jobs/{id}, DELETE /jobs/{id}, result download by URL. One attempt per call.
import {
  type ExternalMediaRoute, type MediaCreationRequest, type MediaRouteCapabilities, type MediaRouteOutput, type ProviderJobStatus,
  MediaResultExpiredError, MediaSubmitRejectedError,
} from "./mediaCreationTypes.js";

export interface HttpJobRouteOptions {
  readonly capabilities: MediaRouteCapabilities & { readonly kind: "external" };
  /** The provider API origin and base path, for example `https://api.example.test/v1`. */
  readonly baseUrl: string;
  /** Returns the bearer token; the value is never logged or stored. */
  readonly credential: () => Promise<string | undefined>;
  readonly fetch?: typeof fetch;
}

const MIME_BY_MODALITY = { image: "image/png", audio: "audio/wav", music: "audio/wav", video: "video/mp4" } as const;

export function createHttpJobRoute(options: HttpJobRouteOptions): ExternalMediaRoute {
  const doFetch = options.fetch ?? fetch;
  const base = options.baseUrl.replace(/\/+$/u, "");
  async function headers(): Promise<Record<string, string>> {
    const token = await options.credential();
    if (!token) throw new Error(`No credential is configured for ${options.capabilities.provider}.`);
    return { authorization: `Bearer ${token}`, accept: "application/json" };
  }
  return {
    capabilities: options.capabilities,
    async submit(request: MediaCreationRequest, signal) {
      const body = {
        model: options.capabilities.model,
        modality: request.modality,
        prompt: request.prompt,
        ...(request.durationSeconds !== undefined ? { durationSeconds: request.durationSeconds } : {}),
        count: request.count ?? 1,
        settings: request.settings ?? {},
        ...(request.inputAssets?.length
          ? { inputAssets: request.inputAssets.map((a) => ({ name: a.name, base64: Buffer.from(a.bytes).toString("base64") })) }
          : {}),
        ...(request.idempotencyKey ? { clientRequestId: request.idempotencyKey } : {}),
      };
      const response = await doFetch(`${base}/jobs`, {
        method: "POST",
        headers: { ...(await headers()), "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
      if (response.status >= 400 && response.status < 500) {
        throw new MediaSubmitRejectedError(`HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const parsed = (await response.json()) as { id?: unknown };
      if (typeof parsed.id !== "string" || !parsed.id) throw new Error("The provider answer carried no job id.");
      return { providerJobId: parsed.id };
    },
    async status(providerJobId, signal): Promise<ProviderJobStatus> {
      const response = await doFetch(`${base}/jobs/${encodeURIComponent(providerJobId)}`, { headers: await headers(), signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const parsed = (await response.json()) as { status?: string; resultUrls?: unknown; message?: unknown };
      switch (parsed.status) {
        case "queued":
        case "running":
          return { status: parsed.status };
        case "canceled":
          return { status: "canceled" };
        case "failed":
          return { status: "failed", message: typeof parsed.message === "string" ? parsed.message : "The provider reported a failure." };
        case "succeeded":
          return {
            status: "succeeded",
            resultUrls: Array.isArray(parsed.resultUrls) ? parsed.resultUrls.filter((u): u is string => typeof u === "string") : [],
          };
        default:
          throw new Error(`Unknown provider status "${String(parsed.status)}".`);
      }
    },
    async cancel(providerJobId, signal) {
      const response = await doFetch(`${base}/jobs/${encodeURIComponent(providerJobId)}`, { method: "DELETE", headers: await headers(), signal });
      if (response.status === 200 || response.status === 202 || response.status === 204) {
        const text = await response.text();
        let state = "canceled";
        try {
          state = (JSON.parse(text) as { status?: string }).status ?? "canceled";
        } catch {
          // An empty body means the provider accepted the cancellation.
        }
        return state === "canceled"
          ? { confirmed: true }
          : { confirmed: false, message: `The provider answered "${state}"; cancellation is not confirmed.` };
      }
      return { confirmed: false, message: `The provider answered HTTP ${response.status} to the cancellation.` };
    },
    async download(resultUrl, signal): Promise<MediaRouteOutput> {
      // Result URLs are pre-signed; no credential is sent to a third-party host.
      const response = await doFetch(resultUrl, { signal });
      if (response.status === 403 || response.status === 404 || response.status === 410) throw new MediaResultExpiredError();
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const modality = Object.keys(options.capabilities.modalities)[0] as keyof typeof MIME_BY_MODALITY;
      const mime = response.headers.get("content-type") ?? MIME_BY_MODALITY[modality] ?? "application/octet-stream";
      const last = new URL(resultUrl).pathname.split("/").pop() || "result";
      return { bytes: new Uint8Array(await response.arrayBuffer()), mime, fileName: last };
    },
  };
}
