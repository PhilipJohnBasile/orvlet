import { useCallback, useState } from "react";

/** Most remembered disclosures kept in this window (oldest dropped first). */
const MAX_REMEMBERED = 500;
const remembered = new Map<string, boolean>();

/**
 * Row 1609 (specs/editor-workspace.md, "Chat and Code"): the open state of a transcript disclosure
 * (an "Activity & checks" card, a "Worked for…" group) outlives a re-render of its virtualized row,
 * for example after Code focus hid the conversation. Window-local and in memory only; `key` must be
 * unique per task and row. Without a key it behaves like `useState`.
 */
export function useRememberedDisclosure(key: string | null, initial: boolean): [boolean, (next: boolean | ((value: boolean) => boolean)) => void] {
  const [open, setOpenState] = useState(() => (key !== null && remembered.has(key) ? remembered.get(key)! : initial));
  const setOpen = useCallback(
    (next: boolean | ((value: boolean) => boolean)) => {
      setOpenState((value) => {
        const resolved = typeof next === "function" ? next(value) : next;
        if (key !== null) {
          remembered.delete(key);
          remembered.set(key, resolved);
          if (remembered.size > MAX_REMEMBERED) remembered.delete(remembered.keys().next().value!);
        }
        return resolved;
      });
    },
    [key],
  );
  return [open, setOpen];
}

/** Test seam: forget every remembered disclosure. */
export function resetRememberedDisclosures(): void {
  remembered.clear();
}
