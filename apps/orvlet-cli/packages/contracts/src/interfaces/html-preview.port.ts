// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Offscreen HTML preview port (specs/visual-replies.md, WS-1C): implemented by the protocol host
// through the owning Local Host -> Main offscreen artifact sandbox.

import type {
  VisualReplyAppearance,
  VisualReplyConsoleMessage,
} from "@orvlet/shared/visual-replies";

export interface HtmlPreviewPortInput {
  sessionId: string;
  html: string;
  width: number;
  appearance: VisualReplyAppearance;
  abortSignal?: AbortSignal;
}

export interface HtmlPreviewPortResult {
  width: number;
  appearance: VisualReplyAppearance;
  contentHeight: number;
  capturedHeight: number;
  screenshotPngBase64: string;
  consoleMessages: VisualReplyConsoleMessage[];
}

export interface HtmlPreviewPort {
  preview(input: HtmlPreviewPortInput): Promise<HtmlPreviewPortResult>;
}
