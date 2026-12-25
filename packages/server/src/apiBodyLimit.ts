import type { HttpBindings } from "@hono/node-server";
import type { MiddlewareHandler } from "hono";

const MAX_API_BODY_BYTES = 1_048_576;

/** Admit the complete, bounded body before handlers can create a connection or issue a ticket. */
export const limitApiBody: MiddlewareHandler<{ Bindings: HttpBindings }> = async (c, next) => {
  const { incoming } = c.env;
  const tooLarge = () => c.json({ error: "Payload Too Large" }, 413, { Connection: "close" });
  if (Number(incoming.headers["content-length"]) > MAX_API_BODY_BYTES) return tooLarge();
  if (incoming.headers["transfer-encoding"] || Number(incoming.headers["content-length"]) > 0) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of incoming.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > MAX_API_BODY_BYTES) return tooLarge();
      chunks.push(chunk);
    }
    if (incoming.method !== "GET" && incoming.method !== "HEAD") {
      c.req.raw = new Request(c.req.url, {
        method: c.req.method,
        headers: c.req.raw.headers,
        signal: c.req.raw.signal,
        body: Buffer.concat(chunks, size),
      });
    }
  }
  await next();
};
