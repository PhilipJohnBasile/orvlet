// The first message held while the first model downloads (specs/ui-redesign.md, row P1-3). Pure.
export interface QueuedFirstMessage {
  text: string;
  queuedAt: number;
}

export interface FirstMessageQueue {
  message: QueuedFirstMessage | null;
}

export function queueFirstMessage(queue: FirstMessageQueue, text: string, now: number): FirstMessageQueue {
  const trimmed = text.trim();
  if (!trimmed) return queue;
  // A second message replaces nothing: it is appended to the held one so nothing the user typed is lost.
  return { message: queue.message ? { text: `${queue.message.text}\n\n${trimmed}`, queuedAt: queue.message.queuedAt } : { text: trimmed, queuedAt: now } };
}

/** What to do when the model's state changes: send once when ready, keep waiting while it downloads, drop on cancel or failure (the text stays in the composer). */
export function resolveFirstMessageQueue(
  queue: FirstMessageQueue,
  modelPhase: "idle" | "starting" | "downloading" | "ready" | "failed" | "cancelled",
): { action: "send" | "wait" | "return-to-composer" | "none"; text?: string; queue: FirstMessageQueue } {
  if (!queue.message) return { action: "none", queue };
  if (modelPhase === "ready") return { action: "send", text: queue.message.text, queue: { message: null } };
  if (modelPhase === "starting" || modelPhase === "downloading") return { action: "wait", queue };
  return { action: "return-to-composer", text: queue.message.text, queue: { message: null } };
}
