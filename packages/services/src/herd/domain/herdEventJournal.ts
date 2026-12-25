export interface HerdEventCursor { stream_id: string; sequence: number }
export interface HerdJournalEvent extends HerdEventCursor {
  event: string;
  data: { pane_id: string; agent?: string | null; agent_status?: string };
}

/** Single bounded event history; filters are subscriber projections, never another history owner. */
export class HerdEventJournal {
  private sequence = 0;
  private bytes = 0;
  private events: Array<{ event: HerdJournalEvent; bytes: number }> = [];
  private listeners = new Set<(event: HerdJournalEvent) => void>();
  constructor(readonly streamId: string, private readonly maxEvents = 512, private readonly maxBytes = 1024 * 1024) {
    if (!Number.isSafeInteger(maxEvents) || maxEvents < 1 || !Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("Invalid pane event retention limits.");
  }
  cursor(): HerdEventCursor { return { stream_id: this.streamId, sequence: this.sequence }; }
  publish(event: string, data: HerdJournalEvent["data"]): void {
    if (this.sequence === Number.MAX_SAFE_INTEGER) throw new Error("The pane event sequence is exhausted.");
    const value: HerdJournalEvent = Object.freeze({ stream_id: this.streamId, sequence: ++this.sequence, event, data: Object.freeze({ ...data }) });
    // Four bytes per UTF-16 code unit is a conservative bound and needs no platform I/O.
    const bytes = JSON.stringify(value).length * 4;
    this.events.push({ event: value, bytes }); this.bytes += bytes;
    while (this.events.length > this.maxEvents || this.bytes > this.maxBytes) this.bytes -= this.events.shift()!.bytes;
    // Snapshot listeners so a subscription attached during delivery starts with replay only.
    for (const listener of Array.from(this.listeners)) listener(value);
  }
  replay(streamId: string, after: number): HerdJournalEvent[] {
    const first = this.events[0]?.event.sequence ?? this.sequence + 1;
    if (streamId !== this.streamId || !Number.isSafeInteger(after) || after < 0 || after > this.sequence || after < first - 1) {
      throw Object.assign(new Error("Pane events are no longer available; read a fresh snapshot."), { code: "events_lost" });
    }
    return this.events.filter((entry) => entry.event.sequence > after).map((entry) => entry.event);
  }
  watch(listener: (event: HerdJournalEvent) => void): () => void {
    this.listeners.add(listener); return () => { this.listeners.delete(listener); };
  }
  close(): void { this.listeners.clear(); this.events = []; this.bytes = 0; }
}
