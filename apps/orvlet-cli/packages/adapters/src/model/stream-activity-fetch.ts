// Raw provider stream activity (specs/interrupted-turns.md, "Sleep"). After the Mac wakes, the
// agent needs to know whether a running model request still receives bytes. Stream events are not
// enough: text can be held back before it becomes an event (local <think> detection, text tool
// calling). This fetch layer reports every body chunk of an event-stream response to the request's
// invocation context. It does not change the bytes.
import { getCurrentModelInvocationContext } from "@orvlet/contracts";

type ProviderFetch = typeof globalThis.fetch;

export function createStreamActivityFetch(fetch: ProviderFetch): ProviderFetch {
  return async (input, init) => {
    // Captured at request time: the body is read later, possibly outside the async context.
    const onActivity = getCurrentModelInvocationContext()?.onProviderStreamActivity;
    const response = await fetch(input, init);
    if (
      !onActivity ||
      !response.body ||
      response.headers.get("content-type")?.toLowerCase().includes("event-stream") !== true
    ) {
      return response;
    }
    onActivity();
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(
      response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            onActivity();
            controller.enqueue(chunk);
          },
        }),
      ),
      { headers, status: response.status, statusText: response.statusText },
    );
  };
}
