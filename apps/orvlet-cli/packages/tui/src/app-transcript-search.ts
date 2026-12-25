// Transcript search in the full-screen TUI (specs/tui.md, "Transcript search, copy on select and
// paste"): the TUI-owned search state, matching over the visible transcript and the key handling.
// Pure except for the hook, which only holds layout/interaction state.
import React from "react";
import type { Message } from "./app-model.js";

export interface TranscriptSearchState {
  query: string;
  /** The current match, an index into the match list. */
  current: number;
}

export interface TranscriptSearchKey {
  name: string;
  ctrl: boolean;
  meta: boolean;
  shift: boolean;
  sequence?: string;
}

export type TranscriptSearchKeyResult =
  | { kind: "update"; state: TranscriptSearchState }
  | { kind: "close" }
  | { kind: "ignored" };

/** The longest query kept. */
export const TRANSCRIPT_SEARCH_MAX_QUERY_CHARS = 200;

export const transcriptMessageId = (index: number) => `transcript-message-${index}`;

/** The text of a transcript row that search looks at: its text and its tool names and titles. */
export function searchableMessageText(message: Message): string {
  const parts = (message.parts ?? []).map((part) => {
    if (part.type === "text" || part.type === "thought") return part.text;
    if (part.type === "tool") return [part.toolName, part.title ?? ""].join(" ");
    return "";
  });
  return [message.content, ...parts].join("\n");
}

/** Indices of the rows that contain the query (case-insensitive), in transcript order. */
export function findTranscriptMatches(messages: readonly Message[], query: string): number[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [];
  const matches: number[] = [];
  messages.forEach((message, index) => {
    if (searchableMessageText(message).toLocaleLowerCase().includes(needle)) matches.push(index);
  });
  return matches;
}

/**
 * One key while the search bar is open: printable keys edit the query (which jumps to the newest
 * match), Enter/Down go to the next older match, Shift+Enter/Up to the next newer one, Escape closes.
 */
export function applyTranscriptSearchKey(
  state: TranscriptSearchState,
  key: TranscriptSearchKey,
  matchCount: number,
): TranscriptSearchKeyResult {
  if (key.name === "escape") return { kind: "close" };
  const isEnter = key.name === "return" || key.name === "enter" || key.name === "linefeed";
  if (isEnter || key.name === "up" || key.name === "down") {
    if (matchCount === 0) return { kind: "update", state };
    const older = (isEnter && !key.shift) || key.name === "up";
    const current = (state.current + (older ? -1 : 1) + matchCount) % matchCount;
    return { kind: "update", state: { ...state, current } };
  }
  if (key.name === "backspace") {
    const query = [...state.query].slice(0, -1).join("");
    return { kind: "update", state: { query, current: Number.MAX_SAFE_INTEGER } };
  }
  if (key.ctrl && key.name === "u") return { kind: "update", state: { query: "", current: 0 } };
  if (key.ctrl || key.meta) return { kind: "ignored" };
  const char = key.sequence ?? (key.name === "space" ? " " : key.name.length === 1 ? key.name : "");
  if (!char || [...char].some((value) => value < " " || value === "\u007f")) return { kind: "ignored" };
  return {
    kind: "update",
    state: { query: `${state.query}${char}`.slice(0, TRANSCRIPT_SEARCH_MAX_QUERY_CHARS), current: Number.MAX_SAFE_INTEGER },
  };
}

/** The current match clamped to the list; a new query starts at the newest match. */
export function currentMatchIndex(state: TranscriptSearchState, matchCount: number): number | undefined {
  if (matchCount === 0) return undefined;
  return Math.min(Math.max(0, state.current), matchCount - 1);
}

export interface TranscriptSearchController {
  state: TranscriptSearchState | undefined;
  matches: number[];
  /** The transcript row of the current match. */
  currentRow: number | undefined;
  open: () => void;
  /** True when the key belonged to the open search bar. */
  handleKey: (key: TranscriptSearchKey) => boolean;
}

export function useTranscriptSearch(messages: readonly Message[]): TranscriptSearchController {
  const [state, setState] = React.useState<TranscriptSearchState | undefined>();
  const stateRef = React.useRef(state);
  stateRef.current = state;
  const messagesRef = React.useRef(messages);
  messagesRef.current = messages;
  const matches = React.useMemo(() => (state ? findTranscriptMatches(messages, state.query) : []), [messages, state]);
  const matchesRef = React.useRef(matches);
  matchesRef.current = matches;
  const index = state ? currentMatchIndex(state, matches.length) : undefined;
  const open = React.useCallback(() => {
    stateRef.current ??= { query: "", current: 0 };
    setState(stateRef.current);
  }, []);
  const handleKey = React.useCallback((key: TranscriptSearchKey) => {
    const current = stateRef.current;
    if (!current) return false;
    const count = matchesRef.current.length;
    const clamped = { ...current, current: currentMatchIndex(current, count) ?? 0 };
    const result = applyTranscriptSearchKey(clamped, key, count);
    // Keys can arrive faster than renders: keep the ref current so each key sees the last one.
    if (result.kind === "close") {
      stateRef.current = undefined;
      setState(undefined);
    } else if (result.kind === "update") {
      stateRef.current = result.state;
      if (result.state.query !== current.query) matchesRef.current = findTranscriptMatches(messagesRef.current, result.state.query);
      setState(result.state);
    }
    // Every key goes to the open bar; control keys it does not use are dropped, not typed.
    return true;
  }, []);
  return { state, matches, currentRow: index === undefined ? undefined : matches[index], open, handleKey };
}
