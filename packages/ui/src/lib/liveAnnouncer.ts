/**
 * Screen-reader announcements for transient events (specs/keyboard-navigation.md, "Screen readers").
 *
 * One polite and one assertive visually hidden live region per document, created on first use and
 * reused. Live regions must exist before their text changes for VoiceOver to speak reliably, so
 * components announce through this module instead of mounting their own short-lived regions.
 */

export type AnnouncementPoliteness = "polite" | "assertive";

/** Messages that arrive within this window are spoken as one. */
export const ANNOUNCE_BATCH_MS = 150;
/** The same text is not repeated within this window. */
export const ANNOUNCE_DEDUPE_MS = 1_000;

const REGION_ID: Record<AnnouncementPoliteness, string> = {
  polite: "orvlet-live-region-polite",
  assertive: "orvlet-live-region-assertive",
};

const VISUALLY_HIDDEN_STYLE =
  "position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;" +
  "clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap;border:0;";

interface AnnouncerScheduler {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
}

export interface LiveAnnouncer {
  announce(message: string, politeness?: AnnouncementPoliteness): void;
}

function ensureRegion(doc: Document, politeness: AnnouncementPoliteness): HTMLElement {
  const existing = doc.getElementById(REGION_ID[politeness]);
  if (existing) return existing;
  const region = doc.createElement("div");
  region.id = REGION_ID[politeness];
  region.setAttribute("role", politeness === "assertive" ? "alert" : "status");
  region.setAttribute("aria-live", politeness);
  region.setAttribute("aria-atomic", "true");
  region.setAttribute("style", VISUALLY_HIDDEN_STYLE);
  region.setAttribute("data-orvlet-live-region", politeness);
  doc.body.appendChild(region);
  return region;
}

/** Testable factory; the app uses the shared `announce` below. */
export function createLiveAnnouncer(
  doc: Document,
  scheduler: AnnouncerScheduler = {
    now: () => Date.now(),
    setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  },
): LiveAnnouncer {
  const pending: Record<AnnouncementPoliteness, string[]> = { polite: [], assertive: [] };
  const flushScheduled: Record<AnnouncementPoliteness, boolean> = {
    polite: false,
    assertive: false,
  };
  const lastSpokenAt = new Map<string, number>();

  const flush = (politeness: AnnouncementPoliteness) => {
    flushScheduled[politeness] = false;
    const messages = pending[politeness].splice(0);
    if (messages.length === 0) return;
    const region = ensureRegion(doc, politeness);
    // Replacing the whole text of an aria-atomic region makes the screen reader speak it again even
    // when the same sentence was spoken earlier.
    region.textContent = messages.join(". ");
  };

  return {
    announce(message, politeness = "polite") {
      const text = message.replace(/\s+/g, " ").trim();
      if (!text) return;
      const now = scheduler.now();
      const key = `${politeness}\u0000${text}`;
      const previous = lastSpokenAt.get(key);
      if (previous !== undefined && now - previous < ANNOUNCE_DEDUPE_MS) return;
      lastSpokenAt.set(key, now);
      if (lastSpokenAt.size > 64) {
        for (const [entry, at] of lastSpokenAt) {
          if (now - at >= ANNOUNCE_DEDUPE_MS) lastSpokenAt.delete(entry);
        }
      }
      if (!pending[politeness].includes(text)) pending[politeness].push(text);
      // Create the region now so it is in the accessibility tree before its text changes.
      const region = ensureRegion(doc, politeness);
      if (!flushScheduled[politeness]) {
        flushScheduled[politeness] = true;
        region.textContent = "";
        scheduler.setTimeout(() => flush(politeness), ANNOUNCE_BATCH_MS);
      }
    },
  };
}

let sharedAnnouncer: LiveAnnouncer | null = null;

/** Speaks `message` to assistive technology without moving focus. No-op outside a browser. */
export function announce(message: string, politeness: AnnouncementPoliteness = "polite"): void {
  if (typeof document === "undefined" || !document.body) return;
  sharedAnnouncer ??= createLiveAnnouncer(document);
  sharedAnnouncer.announce(message, politeness);
}
