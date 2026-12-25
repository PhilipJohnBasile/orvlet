// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Window Host -> Main private bridge for offscreen `html_preview` rendering (specs/visual-replies.md, WS-1C).
import { randomUUID } from "node:crypto";
import { HostResponseTypes } from "@orvlet/shared/channels";
import {
  hostHtmlPreviewRequestSchema,
  type HostHtmlPreviewResult,
  type HtmlPreviewRenderPayload,
  type VisualReplyAppearance,
} from "@orvlet/shared/visual-replies";

export interface HtmlPreviewMainBridge {
  preview(input: {
    html: string;
    width: number;
    appearance: VisualReplyAppearance;
  }): Promise<HtmlPreviewRenderPayload>;
  handleResult(message: HostHtmlPreviewResult): void;
  dispose(): void;
}

export function createHtmlPreviewMainBridge(options: {
  postToMain(message: unknown): void;
  timeoutMs?: number;
}): HtmlPreviewMainBridge {
  const pending = new Map<
    string,
    {
      resolve(value: HostHtmlPreviewResult): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  let disposed = false;

  return {
    async preview(input) {
      if (disposed) throw new Error("This window is closing.");
      const requestId = randomUUID();
      const message = hostHtmlPreviewRequestSchema.parse({
        type: HostResponseTypes.HtmlPreviewRequest,
        requestId,
        html: input.html,
        width: input.width,
        appearance: input.appearance,
      });
      const result = await new Promise<HostHtmlPreviewResult>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(requestId);
          reject(new Error("HTML preview did not answer in time."));
        }, options.timeoutMs ?? 25_000);
        timer.unref?.();
        pending.set(requestId, { resolve, reject, timer });
        try {
          options.postToMain(message);
        } catch {
          pending.delete(requestId);
          clearTimeout(timer);
          reject(new Error("HTML preview is not reachable from this window."));
        }
      });
      if (!result.ok || !result.preview) {
        throw new Error(result.error ?? "HTML preview failed.");
      }
      return result.preview;
    },
    handleResult(message) {
      const entry = pending.get(message.requestId);
      if (!entry) return;
      pending.delete(message.requestId);
      clearTimeout(entry.timer);
      entry.resolve(message);
    },
    dispose() {
      disposed = true;
      for (const [id, entry] of pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error("This window is closing."));
        pending.delete(id);
      }
    },
  };
}
