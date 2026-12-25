// Row 2142 (specs/orvlet-engine-draft-read-ahead-row-2142.md): while the user types, the composer
// hands the finished words of the draft to the running engine so sending does not pay for their
// prefill. The work is always background: a debounce, no await, no error surface; a failed
// read-ahead is simply not there when the message is sent.

import { useCallback, useEffect, useRef } from "react";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import type { OrvletEngineDraftMessage, OrvletEngineDraftRequest } from "@orvlet/shared/orvlet-engine";

/** Match `EngineDraftPrefill.trimmed` on the engine side (row 2142). */
export const DRAFT_READ_AHEAD_MIN_CHARACTERS = 16;
export const DRAFT_READ_AHEAD_MAX_BYTES = 256 * 1024;
export const DRAFT_READ_AHEAD_DEBOUNCE_MS = 600;
const DRAFT_CONVERSATION_MAX_MESSAGES = 60;

/**
 * The prefix of the draft worth prefilling: everything finished, the word in progress left out. A
 * draft ending in whitespace is entirely finished and is read ahead whole. `undefined` when there is
 * nothing worth sending.
 */
export function cutDraftAtLastWhitespace(draft: string): string | undefined {
  if (!draft || new TextEncoder().encode(draft).length > DRAFT_READ_AHEAD_MAX_BYTES) return undefined;
  const endsInWhitespace = /\s$/u.test(draft);
  let prefix = draft;
  if (!endsInWhitespace) {
    const lastWhitespace = draft.search(/\s(?=\S*$)/u);
    if (lastWhitespace < 0) return undefined;
    prefix = draft.slice(0, lastWhitespace + 1);
  }
  if (prefix.length < DRAFT_READ_AHEAD_MIN_CHARACTERS) return undefined;
  if (new TextEncoder().encode(prefix).length > DRAFT_READ_AHEAD_MAX_BYTES) return undefined;
  return prefix;
}

/** The conversation before the message being typed: user turns and settled assistant text. */
export function draftConversationMessages(rows: readonly ConversationRow[]): OrvletEngineDraftMessage[] {
  const messages: OrvletEngineDraftMessage[] = [];
  for (const row of rows) {
    if (row.kind === "userInput") {
      if (row.origin === "synthetic" || !row.text.trim()) continue;
      messages.push({ role: "user", content: row.text });
    } else if (row.kind === "assistantText") {
      if (!row.text.trim()) continue;
      messages.push({ role: "assistant", content: row.text });
    }
  }
  return messages.slice(-DRAFT_CONVERSATION_MAX_MESSAGES);
}

/** The part of the provider settings service the composer needs; structural for a small surface. */
export interface DraftReadAheadService {
  draftOrvletEngineReadAhead?(request: OrvletEngineDraftRequest): Promise<unknown>;
}

export interface UseDraftReadAheadInput {
  text: string;
  messages: readonly OrvletEngineDraftMessage[];
  /** Changes when the conversation itself changed (session and sequence), not per keystroke. */
  conversationKey: string;
  model: string;
  sessionId: string;
  enabled: boolean;
  service?: DraftReadAheadService | undefined;
  debounceMs?: number;
}

/**
 * Debounced, cancellable draft read-ahead. Returns `cancel` for the send path: a read-ahead that has
 * not started is dropped, and one already in flight is ignored when it answers.
 */
export function useDraftReadAhead(input: UseDraftReadAheadInput): { cancel: () => void } {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const generation = useRef(0);
  const messagesRef = useRef(input.messages);
  messagesRef.current = input.messages;
  const debounceMs = input.debounceMs ?? DRAFT_READ_AHEAD_DEBOUNCE_MS;

  const cancel = useCallback(() => {
    generation.current += 1;
    if (timer.current !== undefined) {
      clearTimeout(timer.current);
      timer.current = undefined;
    }
  }, []);

  useEffect(() => {
    const post = input.service?.draftOrvletEngineReadAhead?.bind(input.service);
    if (!input.enabled || !post || !input.model || !input.sessionId) return;
    const draft = cutDraftAtLastWhitespace(input.text);
    if (!draft) return;
    const startGeneration = generation.current + 1;
    generation.current = startGeneration;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      if (generation.current !== startGeneration) return;
      void post({
        model: input.model,
        messages: [...messagesRef.current],
        draft,
        sessionId: input.sessionId,
      }).catch(() => undefined);
    }, debounceMs);
    return () => {
      if (timer.current !== undefined) {
        clearTimeout(timer.current);
        timer.current = undefined;
      }
    };
  }, [debounceMs, input.conversationKey, input.enabled, input.model, input.service, input.sessionId, input.text]);

  return { cancel };
}
