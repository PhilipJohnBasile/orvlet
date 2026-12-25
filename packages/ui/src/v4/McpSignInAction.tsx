// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Inline external-agent MCP OAuth sign-in action rendered directly on timeline warning/error rows
// (specs/composer-and-thread-ergonomics.md). Never navigates away from the task or stores secrets.

import { memo, useCallback, useMemo, useSyncExternalStore } from "react";
import { AlertTriangleIcon, CheckCircle2Icon, ExternalLinkIcon, KeyRoundIcon, Loader2Icon, XIcon } from "lucide-react";
import {
  detectExternalMcpSignInPrompt,
  formatExternalMcpSafeDestination,
  type ExternalMcpSignInPrompt,
} from "@orvlet/shared/external-mcp-signin";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import {
  createExternalMcpSignInController,
  type ExternalMcpSignInController,
} from "@orvlet/services/credential/externalMcpSignIn";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";

let sharedController: ExternalMcpSignInController | null = null;
let sharedOpenExternalRef: ((url: string) => Promise<{ opened: boolean }>) | null = null;

function getDefaultController(
  openExternal: ((url: string) => Promise<{ opened: boolean }>) | undefined,
): ExternalMcpSignInController {
  const opener =
    openExternal ??
    (async () => ({ opened: false }));
  if (!sharedController || sharedOpenExternalRef !== opener) {
    sharedOpenExternalRef = opener;
    sharedController = createExternalMcpSignInController({ openExternal: opener });
  }
  return sharedController;
}

/** Extract an actionable external-agent MCP OAuth sign-in prompt from a timeline row, if present. */
export function detectRowMcpSignInPrompt(row: ConversationRow): ExternalMcpSignInPrompt | null {
  if (row.kind === "toolCall") {
    if (row.status !== "error" && !row.error) return null;
    return detectExternalMcpSignInPrompt({
      toolName: row.toolName,
      errorCode: row.error?.code,
      errorMessage: row.error?.message,
      outputText: row.output?.text,
    });
  }
  if (row.kind === "assistantText") {
    if (row.state === "streaming") return null;
    return detectExternalMcpSignInPrompt({ text: row.text });
  }
  return null;
}

export interface McpSignInActionProps {
  prompt: ExternalMcpSignInPrompt;
  controller?: ExternalMcpSignInController;
  onOpenMcpSettings?: () => void;
  className?: string;
}

export const McpSignInAction = memo(function McpSignInAction({
  prompt,
  controller: injectedController,
  onOpenMcpSettings,
  className,
}: McpSignInActionProps) {
  const platform = useOptionalPlatform();
  const controller = useMemo(
    () => injectedController ?? getDefaultController(platform?.openExternal?.bind(platform)),
    [injectedController, platform],
  );

  const subscribe = useCallback(
    (listener: () => void) => controller.subscribe(listener),
    [controller],
  );
  const getSnapshot = useCallback(
    () => controller.getState(prompt.fingerprint),
    [controller, prompt.fingerprint],
  );
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const status = state?.status ?? "idle";
  const safeDestination = useMemo(
    () => (prompt.authUrl ? formatExternalMcpSafeDestination(prompt.authUrl) : null),
    [prompt.authUrl],
  );

  const handleSignIn = useCallback(() => {
    void controller.signIn(prompt);
  }, [controller, prompt]);

  const handleCancel = useCallback(() => {
    controller.cancel(prompt.fingerprint);
  }, [controller, prompt.fingerprint]);

  return (
    <div
      role="status"
      data-testid="mcp-signin-action"
      data-mcp-server={prompt.serverName}
      data-mcp-signin-status={status}
      className={cn(
        "mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface-subtle px-3 py-2 text-ui-sm text-foreground",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        {status === "completed" ? (
          <CheckCircle2Icon className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />
        ) : status === "error" || prompt.rejectedUrlReason ? (
          <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
        ) : (
          <KeyRoundIcon className="mt-0.5 size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
        )}
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5 font-medium text-foreground">
            <span>MCP authentication required</span>
            <span className="rounded bg-surface px-1.5 py-0.5 font-mono text-ui-xs text-foreground-subtle">
              {prompt.serverName}
            </span>
            {safeDestination ? (
              <span className="truncate text-ui-xs font-normal text-foreground-subtlest">
                {safeDestination}
              </span>
            ) : null}
          </div>
          <p className="text-ui-xs text-foreground-subtle">
            {status === "error" && state?.error
              ? state.error
              : status === "completed" && state?.message
                ? state.message
                : status === "pending" && state?.message
                  ? state.message
                  : prompt.reason}
          </p>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {status === "pending" ? (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled
              data-testid="mcp-signin-pending"
            >
              <Loader2Icon className="mr-1.5 size-3.5 animate-spin" aria-hidden="true" />
              Signing in…
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleCancel}
              aria-label="Cancel sign-in"
              data-testid="mcp-signin-cancel"
            >
              <XIcon className="size-3.5" aria-hidden="true" />
            </Button>
          </>
        ) : prompt.authUrl || injectedController ? (
          <Button
            type="button"
            variant={status === "completed" ? "outline" : "default"}
            size="sm"
            onClick={handleSignIn}
            data-testid="mcp-signin-button"
          >
            <ExternalLinkIcon className="mr-1.5 size-3.5" aria-hidden="true" />
            {status === "error" ? "Retry sign in" : status === "completed" ? "Open again" : "Sign in"}
          </Button>
        ) : onOpenMcpSettings ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onOpenMcpSettings}
            data-testid="mcp-signin-settings-button"
          >
            Open MCP settings
          </Button>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleSignIn}
            data-testid="mcp-signin-button"
          >
            Sign in
          </Button>
        )}
      </div>
    </div>
  );
});
