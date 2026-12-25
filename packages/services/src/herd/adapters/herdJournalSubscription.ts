import { z } from "zod";
import { herdrIdSchema } from "@orvlet/shared/herdr-protocol";
import type { Socket } from "node:net";
import type { HerdEventJournal, HerdJournalEvent } from "../domain/herdEventJournal.js";

/** Connection-scoped projection of the server's journal, with acknowledgement-before-events. */
export function subscribeHerdJournal(input: {
  journal: HerdEventJournal; socket: Socket; params: Record<string, unknown>; requestId: string;
  write(value: unknown): void; release(): void; maxBytes: number;
  setAfterAcknowledgement(callback: () => void): void;
}) {
  const { journal, socket, params } = input;
  const cursor = journal.cursor();
  const explicit = params.after_sequence !== undefined || params.stream_id !== undefined;
  if (explicit && (typeof params.stream_id !== "string" || typeof params.after_sequence !== "number" || !Number.isSafeInteger(params.after_sequence))) {
    throw Object.assign(new Error("A replay cursor requires stream_id and a nonnegative safe-integer after_sequence."), { code: "invalid_params" });
  }
  const replay = journal.replay(explicit ? params.stream_id as string : cursor.stream_id,
    explicit ? params.after_sequence as number : cursor.sequence);
  const filters = z.array(z.looseObject({ type: z.enum(["pane.created", "pane.closed", "pane.agent_status_changed"]), pane_id: herdrIdSchema.optional() })).max(64).safeParse(params.subscriptions ?? []);
  if (!filters.success) throw Object.assign(new Error("Invalid pane event subscriptions."), { code: "invalid_params" });
  const wanted = filters.data;
  let closed = false; let acknowledged = false; let lost = false; let queued: string[] = []; let bytes = 0;
  let stop = () => {};
  const close = () => { if (closed) return; closed = true; queued = []; bytes = 0; stop(); input.release(); };
  const loss = () => {
    lost = true; queued = []; bytes = 0;
    if (!acknowledged || closed) return;
    input.write({ id: input.requestId, error: { code: "events_lost", message: "subscriber fell behind" } });
    close(); socket.end();
  };
  const send = (event: HerdJournalEvent) => {
    if (closed || lost || socket.destroyed || socket.writableEnded || !wanted.some((w) => w.type === event.event && (w.pane_id === undefined || w.pane_id === event.data.pane_id))) return;
    const line = `${JSON.stringify(event)}\n`; const size = Buffer.byteLength(line);
    if ((acknowledged ? socket.writableLength : bytes) + size > input.maxBytes) { loss(); return; }
    if (acknowledged) socket.write(line); else { queued.push(line); bytes += size; }
  };
  stop = journal.watch(send);
  for (const event of replay) send(event);
  input.setAfterAcknowledgement(() => {
    acknowledged = true;
    if (closed || socket.destroyed) { close(); return; }
    if (lost) { loss(); return; }
    for (const line of queued) {
      if (socket.writableLength + Buffer.byteLength(line) > input.maxBytes) { loss(); break; }
      socket.write(line);
    }
    queued = []; bytes = 0;
  });
  return close;
}
