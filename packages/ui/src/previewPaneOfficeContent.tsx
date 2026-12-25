// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Office preview pane router backed by zero-dependency macOS Quick Look preview cards
// (specs/macos-native-preview-and-ui-diet.md).

import { Component, useMemo, type ErrorInfo, type ReactNode } from "react";
import type { FileBinaryPreview } from "@orvlet/shared";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { decodeBase64ToArrayBuffer, type OfficeFilePreviewKind } from "@/lib/officeFilePreview.js";
import { logger } from "@/logger.js";
import { PreviewPaneOfficeDocxContent } from "@/previewPaneOfficeDocxContent.js";
import { PreviewPaneOfficeLegacyDocContent } from "@/previewPaneOfficeLegacyDocContent.js";
import { PreviewPaneOfficeXlsxContent } from "@/previewPaneOfficeXlsxContent.js";

class OfficePreviewErrorBoundary extends Component<
  {
    children: ReactNode;
    fallback: ReactNode;
    resetKey: string;
  },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    logger.error("[PreviewPane] Office preview component render failure", {
      error: error.message,
      componentStack: info.componentStack ?? "",
    });
  }

  componentDidUpdate(previousProps: Readonly<{ resetKey: string }>) {
    if (this.state.hasError && previousProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  render() {
    return this.state.hasError ? this.props.fallback : this.props.children;
  }
}

function OfficePreviewLoading() {
  return (
    <div
      aria-busy="true"
      className="h-full min-h-0 w-full bg-background"
      data-office-preview-pending
    />
  );
}

function OfficePreviewErrorMessage({ children }: { children: ReactNode }) {
  return (
    <div className="p-3 text-ui-base text-destructive" role="alert">
      {children}
    </div>
  );
}

export function PreviewPaneOfficeContent({
  error,
  kind,
  loading,
  onOpenBrowserUrl,
  preview,
  resolvedTheme,
  sourcePath,
}: {
  error: string | null;
  kind: OfficeFilePreviewKind;
  loading: boolean;
  onOpenBrowserUrl?: (url: string) => void;
  preview: FileBinaryPreview | null;
  resolvedTheme: "light" | "dark";
  sourcePath: string;
}) {
  const { intl } = useOrvletIntl();
  const errorMessage = intl.formatMessage({
    id: "codeViewer.officeUnavailable",
  });
  const buffer = useMemo(
    () => (preview ? decodeBase64ToArrayBuffer(preview.dataBase64) : null),
    [preview],
  );

  if (loading || (!error && !buffer)) {
    return <OfficePreviewLoading />;
  }
  if (error || !buffer) {
    return <OfficePreviewErrorMessage>{error ?? errorMessage}</OfficePreviewErrorMessage>;
  }

  const fallback = <OfficePreviewErrorMessage>{errorMessage}</OfficePreviewErrorMessage>;

  return (
    <OfficePreviewErrorBoundary
      fallback={fallback}
      resetKey={`${kind}:${sourcePath}:${preview?.totalBytes ?? 0}`}
    >
      {kind === "excel" ? (
        <PreviewPaneOfficeXlsxContent
          buffer={buffer}
          errorMessage={errorMessage}
          isDark={resolvedTheme === "dark"}
          onOpenBrowserUrl={onOpenBrowserUrl}
          sourcePath={sourcePath}
        />
      ) : kind === "docx" ? (
        <PreviewPaneOfficeDocxContent
          buffer={buffer}
          errorMessage={errorMessage}
          onOpenBrowserUrl={onOpenBrowserUrl}
          sourcePath={sourcePath}
        />
      ) : (
        <PreviewPaneOfficeLegacyDocContent
          buffer={buffer}
          errorMessage={errorMessage}
          onOpenBrowserUrl={onOpenBrowserUrl}
          sourcePath={sourcePath}
        />
      )}
    </OfficePreviewErrorBoundary>
  );
}
