// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// One window's edits to a revisioned document (specs/audio-studio.md, "Songs"): each edit waits for
// the previous one and names the revision that edit returned, so quick successive edits in the same
// window never refuse each other as stale. A change made elsewhere (another window) still makes the
// Host refuse the edit, because the revision is always the last one this window saw.
export interface RevisionEditQueue<T, E> {
  /** The latest document this window holds (set it when a read replaces the document). */
  set(current: T | null): void;
  /** Runs `change` after every earlier edit; resolves to the new document, or null when refused. */
  edit(change: E): Promise<T | null>;
}

export function createRevisionEditQueue<T, E>(send: (current: T, change: E) => Promise<T | null>, onChange: (next: T) => void): RevisionEditQueue<T, E> {
  let latest: T | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  return {
    set(current) {
      latest = current;
    },
    edit(change) {
      const run = chain.then(async () => {
        if (!latest) return null;
        const next = await send(latest, change);
        if (next) {
          latest = next;
          onChange(next);
        }
        return next;
      });
      chain = run.catch(() => undefined);
      return run;
    },
  };
}
