// A scripted model step for row 3453: HTTP 200, then the provider's error inside the body (an SSE event when
// streaming), as a provider sends `server_is_overloaded`.
import type { ServerResponse } from "node:http";

export function writeSseErrorStep(response: ServerResponse, stream: boolean, error: { code: string; message: string; type?: string }): void {
  const body = JSON.stringify({ error: { type: error.type ?? "server_error", code: error.code, message: error.message } });
  response.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" }).end(stream ? `data: ${body}\n\n` : body);
}
