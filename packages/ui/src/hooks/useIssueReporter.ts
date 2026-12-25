import { useCallback } from "react";
import { usePlatform } from "@/hooks/usePlatform.js";
import { ORVLET_ISSUES_URL } from "@/lib/productDocs.js";

/** Open the project tracker only on user action. Never attach workspace or log data. */
export function useIssueReporter(): () => Promise<void> {
  const platform = usePlatform();
  return useCallback(async () => {
    await platform.openExternal(ORVLET_ISSUES_URL);
  }, [platform]);
}
