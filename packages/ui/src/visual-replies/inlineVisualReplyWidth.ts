import {
  normalizeInlineVisualReplyWidthMode,
  type InlineVisualReplyWidthMode,
} from "@orvlet/shared/visual-replies";

const STORAGE_KEY = "orvlet:inline-visual-reply-width";
const listeners = new Set<() => void>();
let inMemoryMode: InlineVisualReplyWidthMode | undefined;

export const inlineVisualReplyWidth = {
  read(): InlineVisualReplyWidthMode {
    if (inMemoryMode !== undefined) return inMemoryMode;
    try {
      return normalizeInlineVisualReplyWidthMode(localStorage.getItem(STORAGE_KEY));
    } catch {
      return "chat";
    }
  },
  write(mode: InlineVisualReplyWidthMode): void {
    try {
      localStorage.setItem(STORAGE_KEY, mode);
      inMemoryMode = undefined;
    } catch {
      inMemoryMode = mode;
    }
    for (const listener of listeners) listener();
  },
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY || event.key === null) {
        inMemoryMode = undefined;
        listener();
      }
    };
    window.addEventListener("storage", onStorage);
    return () => {
      listeners.delete(listener);
      window.removeEventListener("storage", onStorage);
    };
  },
};
