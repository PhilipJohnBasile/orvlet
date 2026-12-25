// An MCP server's URL elicitation (specs/mcp-elicitation.md). The URL and message are untrusted
// server content; opening happens only after the user explicitly chooses Open link.
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ExternalLink, ServerIcon } from "lucide-react";
import type { McpElicitationUrl as McpElicitationUrlData } from "@orvlet/shared/mcp-elicitation";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { cn } from "@/components/lib/utils.js";
import { useApprovalKeyboardArming } from "@/hooks/useApprovalKeyboardArming.js";
import { ApprovalKeysPausedHint } from "@/ApprovalKeyGuard.js";

export type McpElicitationUrlPayload = McpElicitationUrlData;

export type McpElicitationUrlAnswer = { action: "accept" | "decline" | "cancel" };

export function McpElicitationUrl({
  request,
  responding = false,
  onRespond,
}: {
  request: McpElicitationUrlPayload | undefined;
  responding?: boolean;
  onRespond: (answer: McpElicitationUrlAnswer) => void;
}) {
  const { intl } = useOrvletIntl();
  const platform = useOptionalPlatform();
  const [dismissed, setDismissed] = useState(false);
  const awaitingReissue = request?.source === "agent" && request?.recovery === "awaiting-reissue";
  const dismiss = () => request?.source === "agent" ? setDismissed(true) : onRespond({ action: "cancel" });
  const [now, setNow] = useState(() => Date.now());
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState(false);
  const openingRef = useRef(false);
  // Enter or Space on Open link waits for the arming delay (specs/tool-approvals.md, "Keyboard
  // arming after focus changes"); clicks are immediate.
  const rootRef = useRef<HTMLDivElement | null>(null);
  const { armed: keysArmed, keysState } = useApprovalKeyboardArming(rootRef, request?.url);
  const expiresAt = request?.expiresAt;
  const secondsLeft =
    expiresAt === undefined ? null : Math.max(0, Math.ceil((expiresAt - now) / 1_000));
  const expired = secondsLeft === 0;

  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [expiresAt]);

  const parsedUrl = parseSafeUrl(request?.url);
  const safeRequest = request && parsedUrl ? { request, url: parsedUrl } : undefined;
  const validRequest = safeRequest !== undefined;
  const host = safeRequest?.url.host;

  const openLink = async () => {
    if (awaitingReissue || !platform || !request || !parsedUrl || responding || openingRef.current || expired) return;
    if (request.expiresAt !== undefined && Date.now() >= request.expiresAt) {
      setNow(Date.now());
      return;
    }
    openingRef.current = true;
    setOpening(true);
    setOpenError(false);
    try {
      const openResult = await platform.openExternal(parsedUrl.href);
      if (!openResult.opened) {
        setOpenError(true);
        return;
      }
      if (request.expiresAt !== undefined && Date.now() >= request.expiresAt) {
        setNow(Date.now());
        return;
      }
      onRespond({ action: "accept" });
    } catch {
      setOpenError(true);
    } finally {
      openingRef.current = false;
      setOpening(false);
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" && !responding && !opening) {
      event.preventDefault();
      dismiss();
    }
  };

  if (dismissed) return (
    <Button variant="outline" size="sm" data-testid="acp-elicitation-reopen" onClick={() => setDismissed(false)}>
      {intl.formatMessage({ id: "mcpElicitation.reopen" })}
    </Button>
  );

  return (
    <div
      ref={rootRef}
      className={cn("w-full shrink-0 transition-opacity duration-150", !keysArmed && "opacity-80")}
      data-testid="mcp-elicitation-url"
      data-approval-keys={keysState}
      onKeyDown={handleKeyDown}
    >
      <div className="flex w-full max-h-[min(72dvh,42rem)] flex-col overflow-hidden rounded-2xl border border-border bg-popover shadow-xs">
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
          <div className="flex items-start gap-2">
            <ServerIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-foreground-subtle" />
            <div className="min-w-0 flex-1">
            {awaitingReissue && <p role="status" className="text-ui-sm text-foreground-subtle">{intl.formatMessage({ id: "mcpElicitation.awaitingReissue" })}</p>}
              <p
                className="text-ui-base font-medium leading-5 text-foreground"
                data-testid="mcp-elicitation-url-title"
              >
                {intl.formatMessage(
                  {
                    id:
                      request?.source === "agent"
                        ? "mcpElicitation.agentUrlTitle"
                        : "mcpElicitation.urlTitle",
                  },
                  { server: request?.serverName ?? "" },
                )}
              </p>
              <p
                className="mt-1 text-ui-sm text-foreground-subtle"
                data-testid="mcp-elicitation-url-untrusted"
              >
                {intl.formatMessage({
                  id:
                    request?.source === "agent"
                      ? "mcpElicitation.agentUrlUntrusted"
                      : "mcpElicitation.urlUntrusted",
                })}
              </p>
            </div>
          </div>
          {secondsLeft !== null ? (
            <p
              className={
                expired ? "text-ui-sm text-destructive" : "text-ui-sm text-foreground-subtle"
              }
              data-testid="mcp-elicitation-url-time-left"
              aria-live="polite"
            >
              {expired
                ? intl.formatMessage({ id: "mcpElicitation.expired" })
                : intl.formatMessage(
                    { id: "mcpElicitation.urlTimeLeft" },
                    { seconds: String(secondsLeft) },
                  )}
            </p>
          ) : null}
          {safeRequest ? (
            <>
              <p
                className="whitespace-pre-wrap break-words rounded-lg bg-muted px-2 py-1.5 text-ui-base text-foreground"
                data-testid="mcp-elicitation-url-message"
              >
                {safeRequest.request.message}
              </p>
              <div className="flex flex-col gap-1 rounded-lg bg-surface px-2 py-1.5">
                <p className="text-ui-sm font-medium text-foreground-subtle">
                  {intl.formatMessage({ id: "mcpElicitation.urlHost" })}
                </p>
                <code
                  dir="ltr"
                  className="break-all font-mono text-ui-base text-foreground"
                  data-testid="mcp-elicitation-url-host"
                >
                  {host}
                </code>
                <p className="mt-1 text-ui-sm font-medium text-foreground-subtle">
                  {intl.formatMessage({ id: "mcpElicitation.urlAddress" })}
                </p>
                <code
                  dir="ltr"
                  className="break-all font-mono text-ui-base text-foreground"
                  data-testid="mcp-elicitation-url-address"
                >
                  {safeRequest.url.href}
                </code>
              </div>
            </>
          ) : (
            <p
              role="alert"
              className="text-ui-sm text-destructive"
              data-testid="mcp-elicitation-url-invalid"
            >
              {intl.formatMessage({ id: "mcpElicitation.invalidUrl" })}
            </p>
          )}
          {openError ? (
            <p
              role="alert"
              className="text-ui-sm text-destructive"
              data-testid="mcp-elicitation-url-open-error"
            >
              {intl.formatMessage({ id: "mcpElicitation.urlOpenFailed" })}
            </p>
          ) : null}
          {!platform ? (
            <p
              role="alert"
              className="text-ui-sm text-destructive"
              data-testid="mcp-elicitation-url-platform-unavailable"
            >
              {intl.formatMessage({ id: "mcpElicitation.urlOpenUnavailable" })}
            </p>
          ) : null}
        </div>
        <ApprovalKeysPausedHint paused={!keysArmed} className="px-3" />
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border p-2">
          <Button
            variant="ghost"
            disabled={responding || opening}
            onClick={dismiss}
            data-testid="mcp-elicitation-url-cancel"
          >
            {intl.formatMessage({ id: request?.source === "agent" ? "mcpElicitation.dismiss" : "mcpElicitation.cancel" })}
          </Button>
          <Button
            variant="outline"
            disabled={responding || opening || awaitingReissue}
            onClick={() => onRespond({ action: "decline" })}
            data-testid="mcp-elicitation-url-decline"
          >
            {intl.formatMessage({ id: "mcpElicitation.decline" })}
          </Button>
          <Button
            disabled={awaitingReissue || responding || opening || expired || !validRequest || !platform}
            onClick={() => void openLink()}
            data-testid="mcp-elicitation-url-open"
          >
            <ExternalLink aria-hidden className="size-4" />
            {intl.formatMessage({ id: "mcpElicitation.openLink" })}
          </Button>
        </div>
      </div>
    </div>
  );
}

function parseSafeUrl(value: string | undefined): URL | undefined {
  if (!value || value.length > 2_048) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password)
      return undefined;
    return url;
  } catch {
    return undefined;
  }
}
