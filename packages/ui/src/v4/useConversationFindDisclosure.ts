import { useEffect, useRef, useState } from "react";
import {
  subscribeConversationFindReveal,
  type ConversationFindRevealRequest,
} from "./conversationFindHighlightDom.js";

/** Keep the active hit visible without changing the user's disclosure preference. */
export function useConversationFindDisclosure(holds: (request: ConversationFindRevealRequest) => boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const predicate = useRef(holds);
  predicate.current = holds;
  const [revealed, setRevealed] = useState(false);
  const active = useRef<AbortSignal | null>(null);
  const dismissed = useRef<AbortSignal | null>(null);

  useEffect(() => {
    function release() {
      active.current = null;
      setRevealed(false);
    }
    const unsubscribe = subscribeConversationFindReveal((request, scope) => {
      if (scope && (scope.signal.aborted || dismissed.current === scope.signal || !scope.root.contains(ref.current))) {
        return false;
      }
      if (active.current || !predicate.current(request)) return false;
      active.current = scope?.signal ?? new AbortController().signal;
      active.current.addEventListener("abort", release, { once: true });
      setRevealed(true);
      return true;
    });
    return () => {
      unsubscribe();
      active.current?.removeEventListener("abort", release);
      active.current = null;
    };
  }, []);

  function dismiss() {
    dismissed.current = active.current;
    setRevealed(false);
  }
  return { ref, revealed, dismiss };
}
