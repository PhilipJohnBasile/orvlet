// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Protocol client for html_preview (specs/visual-replies.md, WS-1C): sends `interaction/htmlPreview`
// to the owning Local Host, bound to this runtime's own workspace.
import { randomUUID } from "node:crypto";
import type { HtmlPreviewPort, HtmlPreviewPortResult } from "@orvlet/contracts";
import { orvletProtocolMethods, type OrvletWorkspaceRef } from "@orvlet/shared";
import { orvletHtmlPreviewResponseSchema } from "@orvlet/shared/visual-replies";
import { ProtocolRequestError, type OrvletProtocolAgentServerContext } from "./server-types.js";

const HTML_PREVIEW_TIMEOUT_MS = 25_000;

export function createProtocolHtmlPreviewPort(
  context: Pick<OrvletProtocolAgentServerContext, "requestClient">,
  workspace: OrvletWorkspaceRef,
): HtmlPreviewPort {
  return {
    async preview(input): Promise<HtmlPreviewPortResult> {
      input.abortSignal?.throwIfAborted();
      const requestId = `${input.sessionId || "session"}:html-preview:${randomUUID()}`;
      try {
        const response = await context.requestClient(
          orvletProtocolMethods.interactionHtmlPreview,
          {
            requestId,
            sessionId: input.sessionId || "session",
            workspace,
            html: input.html,
            width: input.width,
            appearance: input.appearance,
          },
          orvletHtmlPreviewResponseSchema,
          { signal: input.abortSignal, timeoutMs: HTML_PREVIEW_TIMEOUT_MS },
        );
        if (!response.ok) {
          throw new Error(response.errorMessage || "HTML preview failed on this Orvlet host.");
        }
        return response.preview;
      } catch (error) {
        if (error instanceof ProtocolRequestError && error.code === -32601) {
          throw new Error("html_preview is not supported by this Orvlet host.");
        }
        throw error;
      }
    },
  };
}
