import type { IntlInstance } from "@/i18n/IntlProvider.js";
import { runExportLogsAction } from "@/lib/exportLogsAction.js";
import { ORVLET_ISSUES_URL, ORVLET_PRODUCT_DOCS_URL } from "@/lib/productDocs.js";
import type { IPlatformService } from "@orvlet/shared";

interface HelpMenuActionHandlers {
  openIssueReport: () => Promise<void>;
  openProductDocs: () => void;
  exportLogs: () => void;
}

export function createHelpMenuActionHandlers({
  platform,
  intl,
}: {
  platform: Pick<IPlatformService, "exportLogs" | "openExternal">;
  intl: IntlInstance;
}): HelpMenuActionHandlers {
  return {
    openIssueReport: async () => {
      await platform.openExternal(ORVLET_ISSUES_URL);
    },
    openProductDocs: () => {
      platform.openExternal(ORVLET_PRODUCT_DOCS_URL);
    },
    exportLogs: () => {
      void runExportLogsAction(platform, intl);
    },
  };
}
