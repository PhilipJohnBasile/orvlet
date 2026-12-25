// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Zero-dependency macOS Quick Look preview adapter for Excel (.xlsx/.xlsm/.xls) spreadsheets
// (specs/macos-native-preview-and-ui-diet.md).

import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { MacosOfficeQuickLookSurface } from "@/previewPaneOfficeLegacyDocContent.js";

export function PreviewPaneOfficeXlsxContent({
  buffer,
  errorMessage,
  isDark,
  onOpenBrowserUrl,
  sourcePath,
}: {
  buffer: ArrayBuffer;
  errorMessage: string;
  isDark: boolean;
  onOpenBrowserUrl?: (url: string) => void;
  sourcePath: string;
}) {
  const { intl } = useOrvletIntl();
  const sheetTabsLabel = intl.formatMessage({ id: "codeViewer.excel.sheetTabs" });

  return (
    <MacosOfficeQuickLookSurface
      buffer={buffer}
      errorMessage={errorMessage}
      isDark={isDark}
      kind="excel"
      onOpenBrowserUrl={onOpenBrowserUrl}
      sheetTabsLabel={sheetTabsLabel}
      sourcePath={sourcePath}
    />
  );
}
