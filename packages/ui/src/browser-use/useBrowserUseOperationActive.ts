import { useEffect, useState } from "react";

/**
 * Recycled browser-use tab The mouse icon 5 seconds operation deadline.
 * The icons and browser tips must share this judgment to avoid appearing on the one hand that the tool is still running, and on the other hand that it is over.
 */
export function useBrowserUseOperationActive(operationUntil = 0): boolean {
  const [expiredOperationUntil, setExpiredOperationUntil] = useState(0);
  const isActive = operationUntil > Date.now() && expiredOperationUntil !== operationUntil;

  useEffect(() => {
    const remainingMs = operationUntil - Date.now();
    if (remainingMs <= 0) return;
    const timer = window.setTimeout(() => setExpiredOperationUntil(operationUntil), remainingMs);
    return () => window.clearTimeout(timer);
  }, [operationUntil]);

  return isActive;
}
