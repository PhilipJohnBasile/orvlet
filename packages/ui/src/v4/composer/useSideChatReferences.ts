// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Composer draft hook for `@side-chat` references (ask-first: stages chips only, never sends).

import { useCallback, useEffect, useState } from "react";
import {
  normalizeSideChatWorkspaceKey,
  onAddSideChatReference,
  type SideChatReferenceAttachment,
} from "@/lib/sideChatReference.js";

const MAX_REFS = 6;

export function useSideChatReferences(options: {
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId: string | null;
  enabled?: boolean;
  onAdded?: () => void;
}) {
  const workspaceKey = normalizeSideChatWorkspaceKey(
    options.workspacePath,
    options.workspaceIdentity,
  );
  const [references, setReferences] = useState<SideChatReferenceAttachment[]>([]);

  const addReference = useCallback((ref: SideChatReferenceAttachment) => {
    setReferences((current) => {
      const filtered = current.filter((item) => item.childSessionId !== ref.childSessionId);
      return [...filtered, ref].slice(-MAX_REFS);
    });
  }, []);

  const removeReference = useCallback((id: string) => {
    setReferences((current) => current.filter((item) => item.id !== id));
  }, []);

  const clearReferences = useCallback(() => {
    setReferences([]);
  }, []);

  const replaceReferences = useCallback((next: readonly SideChatReferenceAttachment[]) => {
    setReferences(next.slice(-MAX_REFS));
  }, []);

  useEffect(() => {
    setReferences([]);
  }, [workspaceKey, options.sessionId]);

  useEffect(() => {
    if (options.enabled === false) return;
    return onAddSideChatReference((ref) => {
      if (ref.workspaceKey !== workspaceKey) return;
      if (options.sessionId && ref.parentSessionId && ref.parentSessionId !== options.sessionId) {
        return;
      }
      addReference(ref);
      options.onAdded?.();
    });
  }, [addReference, options.enabled, options.onAdded, options.sessionId, workspaceKey]);

  return {
    sideChatReferences: references,
    addSideChatReference: addReference,
    removeSideChatReference: removeReference,
    clearSideChatReferences: clearReferences,
    replaceSideChatReferences: replaceReferences,
  };
}
