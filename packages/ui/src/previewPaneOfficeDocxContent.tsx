// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Zero-dependency macOS Quick Look preview adapter for Word (.docx) documents
// (specs/macos-native-preview-and-ui-diet.md).

import { MacosOfficeQuickLookSurface } from "@/previewPaneOfficeLegacyDocContent.js";

export function PreviewPaneOfficeDocxContent({
  buffer,
  errorMessage,
  onOpenBrowserUrl,
  sourcePath,
}: {
  buffer: ArrayBuffer;
  errorMessage: string;
  onOpenBrowserUrl?: (url: string) => void;
  sourcePath: string;
}) {
  return (
    <MacosOfficeQuickLookSurface
      buffer={buffer}
      errorMessage={errorMessage}
      kind="docx"
      onOpenBrowserUrl={onOpenBrowserUrl}
      sourcePath={sourcePath}
    />
  );
}
