// Lightweight external store isolating high-frequency draft text updates from
// memoized composer footer / options subtrees (specs/runtime-and-ui-performance.md §5).

export interface ComposerFolderScopeTextStore {
  getText(): string;
  setText(next: string): void;
  subscribe(listener: () => void): () => void;
}

export function createComposerFolderScopeTextStore(initialText = ""): ComposerFolderScopeTextStore {
  let text = initialText;
  const listeners = new Set<() => void>();

  return {
    getText: () => text,
    setText(next: string) {
      if (next === text) return;
      text = next;
      for (const listener of listeners) {
        listener();
      }
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
