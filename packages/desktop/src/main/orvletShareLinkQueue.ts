/**
 * Pure part of `orvlet://recipe` and `orvlet://extension/install` handling (specs/orvlet-links.md).
 * Main parses and validates every link here (the renderer validates again), keeps a small bounded
 * queue addressed to one window, and hands the entries to that window's renderer when it asks. A
 * link never saves or runs anything by itself: the renderer shows it in a confirmation sheet.
 */
import { parseOrvletShareLink, type PendingOrvletShareLink } from "@orvlet/shared";

export const MAX_PENDING_SHARE_LINKS = 10;

export type PendingShareLink = PendingOrvletShareLink;

interface QueuedShareLink extends PendingShareLink {
  targetWebContentsId?: number;
}

export interface OrvletShareLinkQueue {
  /** Parses and queues a link for the window (or the next window that asks when none is given). */
  enqueue(url: string, targetWebContentsId?: number): PendingShareLink;
  /** Links for this window and links without a window, in arrival order; they leave the queue. */
  take(webContentsId: number): PendingShareLink[];
  /** The window closed: its links go to the next window that asks. */
  clearWindow(webContentsId: number): void;
  readonly size: number;
}

const SHOWN_URL_MAX = 4_096;

export function createOrvletShareLinkQueue(options: { now?: () => number } = {}): OrvletShareLinkQueue {
  const now = options.now ?? Date.now;
  let sequence = 0;
  let pending: QueuedShareLink[] = [];
  const strip = ({ targetWebContentsId: _target, ...link }: QueuedShareLink): PendingShareLink => link;
  return {
    enqueue(url, targetWebContentsId) {
      sequence += 1;
      const entry: QueuedShareLink = {
        id: `link-${now()}-${sequence}`,
        receivedAt: now(),
        url: url.length > SHOWN_URL_MAX ? `${url.slice(0, SHOWN_URL_MAX)}…` : url,
        result: parseOrvletShareLink(url),
        ...(targetWebContentsId !== undefined ? { targetWebContentsId } : {}),
      };
      // Bounded: a flood of links keeps only the most recent ones.
      pending = [...pending, entry].slice(-MAX_PENDING_SHARE_LINKS);
      return strip(entry);
    },
    take(webContentsId) {
      const deliver: QueuedShareLink[] = [];
      const keep: QueuedShareLink[] = [];
      for (const entry of pending) {
        if (entry.targetWebContentsId === undefined || entry.targetWebContentsId === webContentsId) deliver.push(entry);
        else keep.push(entry);
      }
      pending = keep;
      return deliver.map(strip);
    },
    clearWindow(webContentsId) {
      pending = pending.map((entry) =>
        entry.targetWebContentsId === webContentsId ? strip(entry) : entry,
      );
    },
    get size() {
      return pending.length;
    },
  };
}
