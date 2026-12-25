// Authenticated requests stay in the Host. Every route is selected by this module, never by a renderer.
import { OPENCODE_TASK_STREAM_LIFETIME_MS, OPENCODE_SERVER_DEFAULT_USERNAME } from "@orvlet/shared/opencode-server";

export class OpenCodeTaskHttp {
  readonly controller = new AbortController();
  private reader?: ReadableStreamDefaultReader<Uint8Array>;
  private buffer = "";
  private decoder = new TextDecoder();
  private bytes = 0;
  private reading = false;
  constructor(readonly url: string, private readonly password: string | undefined, readonly directory: string) {}

  async request(path: string, body?: unknown, method = body === undefined ? "GET" : "POST", signal?: AbortSignal): Promise<Response> {
    const target = new URL(`${this.url}${path}`);
    if (target.origin !== new URL(this.url).origin) throw new Error("OpenCode request escaped its configured origin.");
    target.searchParams.set("directory", this.directory);
    try {
      const response = await fetch(target, {
        method, redirect: "manual",
        headers: { accept: path.endsWith("/event") ? "text/event-stream" : "application/json", "content-type": "application/json", ...(this.password ? { authorization: `Basic ${Buffer.from(`${OPENCODE_SERVER_DEFAULT_USERNAME}:${this.password}`).toString("base64")}` } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.any([this.controller.signal, AbortSignal.timeout(path.endsWith("/event") ? OPENCODE_TASK_STREAM_LIFETIME_MS : 10_000), ...(signal ? [signal] : [])]),
      });
      if (response.status >= 300 && response.status < 400) { await response.body?.cancel(); throw new Error("OpenCode redirected the task request; redirects are refused."); }
      if (!response.ok) { await response.body?.cancel(); throw new Error(`OpenCode task request failed (HTTP ${response.status}).`); }
      return response;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("OpenCode")) throw error;
      throw new Error("OpenCode task connection failed or timed out. Reconnect explicitly to resume the saved session.");
    }
  }
  async json(path: string, body?: unknown, method?: string): Promise<unknown> {
    const response = await this.request(path, body, method);
    if (response.status === 204) return undefined;
    const reader = response.body?.getReader();
    if (!reader) throw new Error("OpenCode returned an empty response.");
    const chunks: Uint8Array[] = []; let size = 0;
    try {
      for (;;) {
        const chunk = await reader.read(); if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > 5 * 1024 * 1024) throw new Error("OpenCode task response exceeds 5 MiB.");
        chunks.push(chunk.value);
      }
      try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown; }
      catch { throw new Error("OpenCode task response is not valid JSON."); }
    } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  }
  async subscribe(line: "1" | "2") {
    const response = await this.request(line === "1" ? "/event" : "/api/event");
    if (!response.headers.get("content-type")?.includes("text/event-stream") || !response.body) {
      await response.body?.cancel(); throw new Error("OpenCode did not return an SSE event stream.");
    }
    this.reader = response.body.getReader();
  }
  async next(): Promise<unknown> {
    if (this.reading) throw new Error("An OpenCode event read is already pending.");
    this.reading = true;
    try {
      for (;;) {
        const end = this.buffer.indexOf("\n\n");
        if (end >= 0) {
          const frame = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 2);
          const data = frame.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
          if (data) { try { return JSON.parse(data) as unknown; } catch { throw new Error("OpenCode SSE event is not valid JSON."); } }
          continue;
        }
        const chunk = await this.reader?.read();
        if (!chunk || chunk.done) throw new Error("OpenCode disconnected before the task completed. No prompt was replayed.");
        this.bytes += chunk.value.byteLength;
        if (this.bytes > 64 * 1024 * 1024) throw new Error("OpenCode task event stream exceeds 64 MiB.");
        this.buffer = (this.buffer + this.decoder.decode(chunk.value, { stream: true })).replace(/\r\n/gu, "\n");
        if (Buffer.byteLength(this.buffer) > 1024 * 1024) throw new Error("OpenCode SSE frame exceeds 1 MiB.");
      }
    } finally { this.reading = false; }
  }
  close() { this.controller.abort(); void this.reader?.cancel().catch(() => undefined); }
}
