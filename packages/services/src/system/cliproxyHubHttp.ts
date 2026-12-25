// Bounded HTTP transport for the Host's manually requested CLIProxyAPI limits reads.
import { CLIPROXY_HUB_MAX_BODY_BYTES } from "@orvlet/shared/cliproxy-hub";

export function hubFailureMessage(error: unknown): string {
  if (error instanceof Error) {
    const seen = new Set<unknown>();
    const parts: string[] = [];
    let current: unknown = error;
    while (current instanceof Error && !seen.has(current)) {
      seen.add(current);
      parts.push(current.message);
      current = current.cause;
    }
    return parts.join(": ");
  }
  return String(error);
}

export function createHubJsonReader(request: typeof globalThis.fetch, timeoutMs: number) {
  const boundedBody = async (response: Response): Promise<string> => {
    if (!response.body) return "";
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > CLIPROXY_HUB_MAX_BODY_BYTES) {
          throw new Error("The hub's answer was larger than 2 MiB.");
        }
        chunks.push(value);
      }
    } catch (error) {
      await reader.cancel().catch(() => undefined);
      throw error;
    }
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
  };

  const getJson = async (url: string, managementKey: string, overallSignal?: AbortSignal): Promise<unknown> => {
    if (url.includes(managementKey) || url.includes(encodeURIComponent(managementKey))) {
      throw new Error(
        "The hub supplied a URL containing credential material; the request was refused.",
      );
    }
    let response: Response;
    try {
      response = await request(url, {
        method: "GET",
        redirect: "error",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${managementKey}`,
        },
        signal: overallSignal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), overallSignal]) : AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const message = hubFailureMessage(error);
      if (/redirect/iu.test(message)) {
        throw new Error("The hub answered with a redirect; redirects are refused.");
      }
      if (/abort|timeout|timed out/iu.test(message)) {
        throw new Error(`The hub did not answer within ${Math.round(timeoutMs / 1_000)} s.`);
      }
      throw new Error("The hub could not be reached.");
    }
    if (!response.ok) {
      // Never read or echo a hub response body; it can contain account or credential material.
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 401 || response.status === 403) {
        throw new Error(`The hub refused the management key (HTTP ${response.status}).`);
      }
      throw new Error(`The hub answered HTTP ${response.status}.`);
    }
    let text: string;
    try {
      text = await boundedBody(response);
    } catch {
      throw new Error("The hub answer could not be read within the time and 2 MiB size limits.");
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error("The hub's answer was not valid JSON.");
    }
  };

  return getJson;
}
