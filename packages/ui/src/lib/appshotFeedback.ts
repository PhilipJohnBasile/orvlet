// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3151: capture feedback for an appshot (a short sound, a flash of the window, a thumbnail that flies to the
// composer) and the list of captures that have not reached a draft yet. Each kind of feedback is its own switch in
// Settings; a capture that finds no composer is kept on this device until it is saved to a draft.
export interface AppshotFeedbackSettings {
  sound: boolean;
  flash: boolean;
  flyIn: boolean;
}

export const PENDING_APPSHOTS_KEY = "orvlet-appshot-pending:v1";
const MAX_PENDING = 5;
const MAX_PENDING_CHARS = 12 * 1024 * 1024;

export interface PendingAppshot {
  id: string;
  savedAt: number;
  delivery: unknown;
}

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readPendingAppshots(store: Pick<Storage, "getItem"> | null = storage()): PendingAppshot[] {
  if (!store) return [];
  try {
    const parsed: unknown = JSON.parse(store.getItem(PENDING_APPSHOTS_KEY) ?? "[]");
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is PendingAppshot => typeof entry === "object" && entry !== null && typeof (entry as PendingAppshot).id === "string")
      : [];
  } catch {
    return [];
  }
}

function writePending(entries: PendingAppshot[], store: Pick<Storage, "setItem"> | null): void {
  if (!store) return;
  try {
    store.setItem(PENDING_APPSHOTS_KEY, JSON.stringify(entries));
  } catch {
    // A full store keeps the capture only until the window closes.
  }
}

export function addPendingAppshot(id: string, delivery: unknown, now = Date.now(), store: Storage | null = storage()): void {
  const size = JSON.stringify(delivery).length;
  if (size > MAX_PENDING_CHARS) return;
  writePending([...readPendingAppshots(store).filter((entry) => entry.id !== id), { id, savedAt: now, delivery }].slice(-MAX_PENDING), store);
}

export function removePendingAppshot(id: string, store: Storage | null = storage()): void {
  writePending(readPendingAppshots(store).filter((entry) => entry.id !== id), store);
}

function playClick(): void {
  try {
    const Context = globalThis.AudioContext;
    if (!Context) return;
    const context = new Context();
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.frequency.value = 1100;
    gain.gain.setValueAtTime(0.06, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.12);
    oscillator.connect(gain).connect(context.destination);
    oscillator.start();
    oscillator.stop(context.currentTime + 0.13);
    oscillator.onended = () => void context.close();
  } catch {
    // No audio device: the capture still works.
  }
}

/** Shows the enabled feedback for one capture; `thumbnailUrl` is the captured image. */
export function runAppshotFeedback(settings: AppshotFeedbackSettings, thumbnailUrl: string, doc: Document = document): string[] {
  const shown: string[] = [];
  if (settings.sound) {
    playClick();
    shown.push("sound");
  }
  if (settings.flash) {
    const flash = doc.createElement("div");
    flash.setAttribute("data-appshot-flash", "true");
    flash.style.cssText = "position:fixed;inset:0;z-index:2147483000;background:#fff;opacity:.7;pointer-events:none;transition:opacity .25s";
    doc.body.appendChild(flash);
    requestAnimationFrame(() => {
      flash.style.opacity = "0";
    });
    globalThis.setTimeout(() => flash.remove(), 400);
    shown.push("flash");
  }
  if (settings.flyIn) {
    const image = doc.createElement("img");
    image.src = thumbnailUrl;
    image.setAttribute("data-appshot-flyin", "true");
    image.style.cssText = "position:fixed;left:50%;top:40%;width:160px;z-index:2147483000;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.3);pointer-events:none;transition:transform .5s ease-in,opacity .5s ease-in;transform:translate(-50%,-50%) scale(1)";
    doc.body.appendChild(image);
    requestAnimationFrame(() => {
      image.style.transform = "translate(-50%, 28vh) scale(.3)";
      image.style.opacity = "0";
    });
    globalThis.setTimeout(() => image.remove(), 700);
    shown.push("flyIn");
  }
  return shown;
}
