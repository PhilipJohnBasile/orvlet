import { z } from "zod";

const frame = z.object({
  choices: z.tuple([z.object({ text: z.string(), finish_reason: z.enum(["stop", "length"]).nullable() })]),
});

/** The native FIM route emits one JSON data line per event and a final [DONE]. */
export async function readFimStream(response: Response, signal: AbortSignal, preview: (text: string) => void): Promise<string> {
  if (response.headers.get("content-type")?.split(";")[0]?.trim() !== "text/event-stream" || !response.body) {
    throw new Error("Expected a native FIM event stream.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "";
  let text = "";
  let finished = false;
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) throw new Error("The native FIM stream ended before its completion marker.");
      bytes += value.byteLength;
      if (bytes > 1024 * 1024) throw new Error("The native FIM stream exceeded its size limit.");
      pending += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = pending.indexOf("\n")) !== -1) {
        const line = pending.slice(0, end).trimEnd();
        pending = pending.slice(end + 1);
        if (!line || line.startsWith(":")) continue;
        if (!line.startsWith("data:")) throw new Error("Unexpected native FIM event.");
        const data = line.slice(5).trimStart();
        if (data === "[DONE]" && finished) return text;
        const parsed = frame.safeParse(JSON.parse(data));
        if (!parsed.success || finished) throw new Error("Invalid native FIM completion event.");
        const choice = parsed.data.choices[0];
        finished = choice.finish_reason !== null;
        if (choice.text) {
          text += choice.text;
          if (text.length > 64_000) throw new Error("The native FIM completion exceeded its size limit.");
          preview(text);
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
