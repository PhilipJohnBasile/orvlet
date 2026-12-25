// Rooms (specs/model-rooms.md, "Local models"): one sequential lane for turns of models served from
// this Mac or the local network, across all rooms, so two local turns never compete for memory.

export class RoomLocalLane {
  #busy = false;
  readonly #waiting: Array<{ grant: () => void; signal: AbortSignal; onAbort: () => void }> = [];

  get busy(): boolean {
    return this.#busy;
  }

  /** Resolves with a release function once the lane is free; rejects when the signal aborts first. */
  acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    if (!this.#busy) {
      this.#busy = true;
      return Promise.resolve(this.#releaser());
    }
    return new Promise((resolve, reject) => {
      const entry = {
        signal,
        grant: () => {
          signal.removeEventListener("abort", entry.onAbort);
          resolve(this.#releaser());
        },
        onAbort: () => {
          const index = this.#waiting.indexOf(entry);
          if (index >= 0) this.#waiting.splice(index, 1);
          reject(signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError"));
        },
      };
      signal.addEventListener("abort", entry.onAbort, { once: true });
      this.#waiting.push(entry);
    });
  }

  #releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.#waiting.shift();
      if (next) next.grant();
      else this.#busy = false;
    };
  }
}
