export type ProviderEndpointCompletion =
  | { readonly outcome: "success" }
  | { readonly outcome: "transient-failure" }
  | { readonly outcome: "rate-limited"; readonly retryAfterMs?: number }
  | { readonly outcome: "authentication-failure" }
  | { readonly outcome: "cancelled" };

type ProviderFetch = typeof globalThis.fetch;

/** Releases a Host endpoint reservation when the selected physical response ends. */
export function createProviderEndpointLeaseFetch(
  fetch: ProviderFetch,
  options: {
    readonly leaseId: string;
    readonly complete: (leaseId: string, completion: ProviderEndpointCompletion) => Promise<void>;
  },
): ProviderFetch {
  let completed = false;
  const complete = async (completion: ProviderEndpointCompletion) => {
    if (completed) return;
    completed = true;
    await options.complete(options.leaseId, completion).catch(() => undefined);
  };

  return async (input, init) => {
    let response: Response;
    try {
      response = await fetch(input, init);
    } catch (error) {
      await complete(init?.signal?.aborted ? { outcome: "cancelled" } : { outcome: "transient-failure" });
      throw error;
    }
    if (!response.body) {
      await complete(responseCompletion(response));
      return response;
    }

    const reader = response.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const result = await reader.read();
          if (result.done) {
            await complete(responseCompletion(response));
            controller.close();
          } else {
            controller.enqueue(result.value);
          }
        } catch (error) {
          await complete({ outcome: "transient-failure" });
          controller.error(error);
        }
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => undefined);
        await complete({ outcome: "cancelled" });
      },
    });
    return new Response(body, {
      headers: response.headers,
      status: response.status,
      statusText: response.statusText,
    });
  };
}

function responseCompletion(response: Response): ProviderEndpointCompletion {
  if (response.status === 401 || response.status === 403) return { outcome: "authentication-failure" };
  if (response.status === 429 || response.status === 402) {
    const retryAfterMs = parseRetryAfterMs(response.headers);
    return { outcome: "rate-limited", ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
  }
  return response.ok ? { outcome: "success" } : { outcome: "transient-failure" };
}

function parseRetryAfterMs(headers: Headers, now = Date.now()): number | undefined {
  const retryAfterMs = headers.get("retry-after-ms");
  if (retryAfterMs !== null && /^\d+$/u.test(retryAfterMs)) {
    return Math.min(86_400_000, Number(retryAfterMs));
  }
  const retryAfter = headers.get("retry-after")?.trim();
  if (!retryAfter) return undefined;
  if (/^\d+(?:\.\d+)?$/u.test(retryAfter)) {
    return Math.min(86_400_000, Math.round(Number(retryAfter) * 1_000));
  }
  const date = Date.parse(retryAfter);
  return Number.isNaN(date) ? undefined : Math.min(86_400_000, Math.max(0, date - now));
}
