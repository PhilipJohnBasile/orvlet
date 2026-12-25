// Interaction state for specs/tui-v508-terminal-additions.md: the cleared-draft slot, prompt-history
// search and the leader overlay. The TUI owns all of it (input/layout state only); nothing here is
// written to disk. The keyboard hook routes keys through `handleV508Key` (app-v508-keys.ts).
import type { KeyEvent } from "@mbears/opentui-core";
import React, { useCallback, useMemo, useRef, useState } from "react";
import { toDraftAttachments } from "./app-input.js";
import { findTuiLeaderBinding, type ResolvedTuiLeader, type TuiLeaderAction } from "./app-leader.js";
import type { DraftAttachment } from "./app-model.js";
import type { TuiOptions, TuiPromptAttachment } from "./types.js";

export { useWarnings } from "./app-warnings-controller.js";

export const HISTORY_SEARCH_LIMIT = 50;

type DraftState = { text: string; attachments: DraftAttachment[] };

export interface TuiClearedDraftSlot {
  /** Saves a non-empty draft; an empty one leaves the slot as it was. */
  save(draft: DraftState): void;
  /** Takes the slot (it is emptied). */
  take(): DraftState | undefined;
  clear(): void;
  has(): boolean;
}

export function useClearedDraftSlot(): TuiClearedDraftSlot {
  const slot = useRef<DraftState | undefined>(undefined);
  return useMemo(
    () => ({
      save(draft) {
        if (!draft.text && draft.attachments.length === 0) return;
        slot.current = { text: draft.text, attachments: [...draft.attachments] };
      },
      take() {
        const value = slot.current;
        slot.current = undefined;
        return value;
      },
      clear() {
        slot.current = undefined;
      },
      has() {
        return slot.current !== undefined;
      },
    }),
    [],
  );
}

export type HistorySearchEntry = { text: string; attachments?: TuiPromptAttachment[] };

export interface HistorySearchState {
  query: string;
  matches: readonly HistorySearchEntry[];
  index: number;
  previous: DraftState;
}

/** Case-insensitive substring filter; screen prompts first, then stored ones, equal texts once. */
export function mergeHistoryMatches(
  query: string,
  screenPrompts: readonly string[],
  stored: readonly HistorySearchEntry[],
  limit = HISTORY_SEARCH_LIMIT,
): HistorySearchEntry[] {
  const needle = query.trim().toLowerCase();
  const seen = new Set<string>();
  const result: HistorySearchEntry[] = [];
  const consider = (entry: HistorySearchEntry) => {
    if (result.length >= limit || seen.has(entry.text)) return;
    if (needle && !entry.text.toLowerCase().includes(needle)) return;
    seen.add(entry.text);
    result.push(entry);
  };
  for (let index = screenPrompts.length - 1; index >= 0; index -= 1) consider({ text: screenPrompts[index]! });
  for (const entry of stored) consider(entry);
  return result;
}

export interface TuiHistorySearchController {
  state: HistorySearchState | undefined;
  open(): void;
  handleKey(key: KeyEvent): void;
  /** Records a prompt sent on this screen. */
  recordSent(text: string): void;
}

export function useHistorySearch(input: {
  options: Pick<TuiOptions, "searchInputHistory">;
  getDraft: () => DraftState;
  restoreDraft: (draft: DraftState) => void;
  nextAttachmentIdRef: React.MutableRefObject<number>;
  setStatus: (status: string) => void;
}): TuiHistorySearchController {
  const [state, setState] = useState<HistorySearchState | undefined>(undefined);
  const stateRef = useRef<HistorySearchState | undefined>(undefined);
  const screenPrompts = useRef<string[]>([]);
  const generation = useRef(0);
  const inputRef = useRef(input);
  inputRef.current = input;
  const update = useCallback((next: HistorySearchState | undefined) => {
    stateRef.current = next;
    setState(next);
  }, []);
  const search = useCallback(
    (query: string, previous: DraftState) => {
      const ticket = ++generation.current;
      const local = mergeHistoryMatches(query, screenPrompts.current, []);
      update({ query, matches: local, index: 0, previous });
      const reader = inputRef.current.options.searchInputHistory;
      if (!reader) return;
      void reader(query, HISTORY_SEARCH_LIMIT).then(
        (stored) => {
          const current = stateRef.current;
          if (ticket !== generation.current || !current) return;
          update({ ...current, matches: mergeHistoryMatches(query, screenPrompts.current, stored) });
        },
        () => inputRef.current.setStatus("Could not read prompt history."),
      );
    },
    [update],
  );
  const open = useCallback(() => {
    search("", inputRef.current.getDraft());
    inputRef.current.setStatus("Search prompt history: type to filter, Enter inserts, Esc cancels.");
  }, [search]);
  const handleKey = useCallback(
    (key: KeyEvent) => {
      const current = stateRef.current;
      if (!current) return;
      const close = () => {
        generation.current += 1;
        update(undefined);
      };
      if (key.name === "escape") {
        close();
        inputRef.current.restoreDraft(current.previous);
        inputRef.current.setStatus("Prompt history search cancelled.");
        return;
      }
      if (key.name === "return" || key.name === "enter" || key.name === "linefeed") {
        const match = current.matches[current.index];
        close();
        if (!match) {
          inputRef.current.setStatus("No matching prompt.");
          return;
        }
        const attachments = toDraftAttachments(match.attachments, () => inputRef.current.nextAttachmentIdRef.current++);
        for (const attachment of attachments) {
          inputRef.current.nextAttachmentIdRef.current = Math.max(inputRef.current.nextAttachmentIdRef.current, attachment.id + 1);
        }
        inputRef.current.restoreDraft({ text: match.text, attachments });
        inputRef.current.setStatus("Inserted the prompt from history; edit it or press Enter to send.");
        return;
      }
      if ((key.ctrl && key.name === "r") || key.name === "up") {
        update({ ...current, index: Math.min(current.index + 1, Math.max(0, current.matches.length - 1)) });
        return;
      }
      if (key.name === "down") {
        update({ ...current, index: Math.max(0, current.index - 1) });
        return;
      }
      if (key.ctrl && key.name === "u") {
        search("", current.previous);
        return;
      }
      if (key.name === "backspace") {
        search(current.query.slice(0, -1), current.previous);
        return;
      }
      if (key.ctrl || key.meta) return;
      const char = key.sequence ?? (key.name === "space" ? " " : key.name.length === 1 ? key.name : "");
      if (!char || [...char].some((value) => value < " " || value === "\u007f")) return;
      search(`${current.query}${char}`.slice(0, 200), current.previous);
    },
    [search, update],
  );
  const recordSent = useCallback((text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    screenPrompts.current = [...screenPrompts.current.filter((entry) => entry !== trimmed), trimmed].slice(-200);
  }, []);
  return { state, open, handleKey, recordSent };
}

export interface TuiLeaderOverlayController {
  open: boolean;
  message: string | undefined;
  leader: ResolvedTuiLeader | null;
  openPanel(): void;
  handleKey(key: KeyEvent): void;
}

export function useLeaderOverlay(input: {
  leader: ResolvedTuiLeader | null;
  runAction: (action: TuiLeaderAction) => void;
  runCommand: (command: string) => void;
  onOpen?: (leader: ResolvedTuiLeader) => void;
}): TuiLeaderOverlayController {
  const [state, setState] = useState<{ open: boolean; message?: string }>({ open: false });
  const openRef = useRef(false);
  const inputRef = useRef(input);
  inputRef.current = input;
  const set = useCallback((next: { open: boolean; message?: string }) => {
    openRef.current = next.open;
    setState(next);
  }, []);
  const openPanel = useCallback(() => {
    set({ open: true });
    if (inputRef.current.leader) inputRef.current.onOpen?.(inputRef.current.leader);
  }, [set]);
  const handleKey = useCallback(
    (key: KeyEvent) => {
      if (!openRef.current) return;
      const leader = inputRef.current.leader;
      if (key.name === "escape" || !leader) {
        set({ open: false });
        return;
      }
      const binding = findTuiLeaderBinding(leader, key);
      if (!binding) {
        set({ open: true, message: `No command on ${key.name}.` });
        return;
      }
      set({ open: false });
      if (binding.target.kind === "action") inputRef.current.runAction(binding.target.action);
      else inputRef.current.runCommand(binding.target.command);
    },
    [set],
  );
  return { open: state.open, message: state.message, leader: input.leader, openPanel, handleKey };
}

/** A session switch (/new, /resume, /fork) empties the cleared-draft slot. */
export function useSessionSwitchClearsSlot<Result extends { resetSessionProjection?: boolean }>(
  apply: (result: Result, preserveTurnState?: boolean) => void,
  slot: TuiClearedDraftSlot,
  onSessionSwitch?: () => void,
): (result: Result, preserveTurnState?: boolean) => void {
  return useCallback(
    (result: Result, preserveTurnState?: boolean) => {
      if (result.resetSessionProjection) {
        slot.clear();
        onSessionSwitch?.();
      }
      apply(result, preserveTurnState);
    },
    [apply, slot, onSessionSwitch],
  );
}
