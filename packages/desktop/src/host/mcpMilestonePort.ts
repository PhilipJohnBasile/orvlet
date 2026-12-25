import type { MessagePortMain } from "electron";
import type { MilestonePortOpen, MilestoneSource } from "@orvlet/shared/mcp-events-publisher";

/** One page per credit. When the consumer or Host closes, abort a pending read immediately. */
export function serveMcpMilestonePort(port: MessagePortMain, source: MilestoneSource, open: MilestonePortOpen, lifetime: AbortSignal): void {
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, lifetime]);
  const items = open.operation === "follow" ? source.follow(open.query, open.workspaces, signal)[Symbol.asyncIterator]() : null;
  let busy = false;
  let polled = false;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", close);
    abort.abort();
    port.close();
    void items?.return?.().catch(() => undefined);
  };
  signal.addEventListener("abort", close, { once: true });
  port.once("close", close);
  port.on("message", async ({ data }: { data: unknown }) => {
    if (busy || polled || data !== "next") {
      close();
      return;
    }
    busy = true;
    try {
      const page = items ? (await items.next()).value : await source.poll(open.query, open.workspaces, signal);
      if (signal.aborted) return;
      polled = !items;
      port.postMessage(page ? { type: "page", page } : { type: "closed" });
    } catch {
      close();
    } finally {
      busy = false;
    }
  });
  port.start();
}
