// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Cross-thread and browser-annotation dictation session router (WS-2E).
 * Pins every active dictation session to its immutable originating target (`task` or
 * `browser-annotation`) so switching active threads never cancels recording or misroutes text.
 */

import type { TextGeneratorService } from "../text-generation/textGeneratorService.js";

export type DictationOriginTarget =
  | { kind: "task"; taskId: string; workspaceKey?: string }
  | { kind: "browser-annotation"; pageKey: string; taskId?: string };

export interface ActiveDictationSession {
  sessionId: string;
  origin: DictationOriginTarget;
  startedAt: number;
  bufferedSegments: string[];
}

export interface RoutedDictationTranscript {
  sessionId: string;
  origin: DictationOriginTarget;
  text: string;
  isFinal: boolean;
  /** True when the user is currently viewing a different task than the pinned origin. */
  backgrounded: boolean;
}

export interface DictationSessionRouterDeps {
  /** Optional local-only transcript cleanup hook (e.g. `voiceTranscriptCleanup` TextGenerator). */
  cleanupTranscript?: (text: string) => Promise<string>;
  /**
   * Optional TextGeneratorService; when `cleanupTranscript` is omitted, routes final transcripts
   * through the `voiceTranscriptCleanup` purpose binding when configured.
   */
  textGeneratorService?: Pick<TextGeneratorService, "tryGenerateForPurpose">;
  now?: () => number;
}

export interface DictationSessionRouter {
  startSession(input: { sessionId: string; origin: DictationOriginTarget }): ActiveDictationSession;
  routeTranscript(input: {
    sessionId: string;
    text: string;
    isFinal: boolean;
    activeTaskId?: string | null;
  }): Promise<RoutedDictationTranscript | null>;
  endSession(sessionId: string): ActiveDictationSession | null;
  getSession(sessionId: string): ActiveDictationSession | null;
  listActiveSessions(): ActiveDictationSession[];
}

function freezeOrigin(origin: DictationOriginTarget): DictationOriginTarget {
  return origin.kind === "task"
    ? Object.freeze({
        kind: "task" as const,
        taskId: origin.taskId,
        ...(origin.workspaceKey ? { workspaceKey: origin.workspaceKey } : {}),
      })
    : Object.freeze({
        kind: "browser-annotation" as const,
        pageKey: origin.pageKey,
        ...(origin.taskId ? { taskId: origin.taskId } : {}),
      });
}

export function createDictationSessionRouter(
  deps: DictationSessionRouterDeps = {},
): DictationSessionRouter {
  const now = deps.now ?? Date.now;
  const sessions = new Map<string, ActiveDictationSession>();

  const startSession: DictationSessionRouter["startSession"] = ({ sessionId, origin }) => {
    const id = sessionId.trim();
    if (!id) throw new Error("Dictation session id cannot be empty.");
    const session: ActiveDictationSession = {
      sessionId: id,
      origin: freezeOrigin(origin),
      startedAt: now(),
      bufferedSegments: [],
    };
    sessions.set(id, session);
    return session;
  };

  const cleanupFinalTranscript =
    deps.cleanupTranscript ??
    (deps.textGeneratorService
      ? async (rawText: string) => {
          const generated = await deps.textGeneratorService!.tryGenerateForPurpose(
            "voiceTranscriptCleanup",
            { prompt: rawText },
          );
          return generated?.text ?? rawText;
        }
      : undefined);

  const routeTranscript: DictationSessionRouter["routeTranscript"] = async ({
    sessionId,
    text,
    isFinal,
    activeTaskId,
  }) => {
    const session = sessions.get(sessionId);
    if (!session) return null;
    let resolvedText = text;
    if (isFinal && text.trim() && cleanupFinalTranscript) {
      try {
        const cleaned = (await cleanupFinalTranscript(text)).trim();
        if (cleaned) resolvedText = cleaned;
      } catch {
        // Never drop spoken text if optional local transcript cleanup fails.
        resolvedText = text;
      }
    }
    if (isFinal && resolvedText.trim()) {
      session.bufferedSegments.push(resolvedText);
    }
    const backgrounded =
      session.origin.kind === "task"
        ? activeTaskId !== undefined && activeTaskId !== session.origin.taskId
        : session.origin.taskId !== undefined &&
          activeTaskId !== undefined &&
          activeTaskId !== session.origin.taskId;
    return {
      sessionId: session.sessionId,
      origin: session.origin,
      text: resolvedText,
      isFinal,
      backgrounded,
    };
  };

  const endSession: DictationSessionRouter["endSession"] = (sessionId) => {
    const existing = sessions.get(sessionId) ?? null;
    sessions.delete(sessionId);
    return existing;
  };

  return {
    startSession,
    routeTranscript,
    endSession,
    getSession: (sessionId) => sessions.get(sessionId) ?? null,
    listActiveSessions: () => Array.from(sessions.values()),
  };
}
