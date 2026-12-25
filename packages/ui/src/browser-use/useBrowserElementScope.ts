import { useCallback, useEffect, useRef } from "react";

/** Liveness only: delayed page tools must not publish into a replacement document or task. */
export function useBrowserElementScope(key: string, enabled: boolean) {
  const state = useRef({ key, enabled, revision: 0 });
  if (state.current.key !== key || state.current.enabled !== enabled) {
    state.current = { key, enabled, revision: state.current.revision + 1 };
  }
  const invalidate = useCallback(() => { state.current.revision += 1; }, []);
  const captureValidity = useCallback(() => {
    const revision = state.current.revision;
    return () => state.current.enabled && state.current.revision === revision;
  }, []);
  useEffect(() => {
    state.current.enabled = enabled;
    return () => { state.current.enabled = false; invalidate(); };
  }, [enabled, invalidate]);
  return { captureValidity, invalidate };
}
