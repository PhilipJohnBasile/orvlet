// The file editor toolbar's language-server status (specs/file-editor.md, "Language intelligence").
import { AlertTriangleIcon, BracesIcon, CircleAlertIcon, LoaderIcon, SparklesIcon, XIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { openLanguageServerSettings } from "@/lib/completionSettingsNavigation.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import type { CompletionStatus, LanguageServerStatus } from "./CodeEditorView.js";

export function LanguageServerStatusChip({ status }: { status: LanguageServerStatus | null }) {
  const openSettingsTab = useOptionalTabStore((state) => state.openSettingsTab);
  if (!status || status.kind === "off" || status.kind === "untrusted") return null;
  if (status.kind === "none" && !status.suggestion) return null;
  const problem =
    status.kind === "stopped" ||
    status.kind === "failed" ||
    status.kind === "blocked";
  const serverName = status.kind === "none" ? status.suggestion?.serverName : undefined;
  const displayText =
    status.kind === "connected"
      ? status.serverName
      : status.kind === "none" && serverName
        ? "Language tools unavailable"
        : status.text;
  const setupAriaLabel = serverName
    ? `Set up ${serverName} in Settings → Appearance → File editor`
    : "Set up language tools in Settings → Appearance → File editor";
  const title =
    status.kind === "none" && status.suggestion
      ? `${status.suggestion.serverName} can provide code intelligence for this file. Open Settings → Appearance → File editor → Language servers${status.suggestion.installCommand ? ` (${status.suggestion.installCommand})` : ""}.`
      : status.text;
  if (status.kind === "none" || status.kind === "blocked") {
    return (
      <span
        className={cn(
          "ml-1 flex min-w-0 max-w-64 items-center overflow-hidden text-ui-sm",
          problem ? "text-destructive" : "text-foreground-subtle",
        )}
        data-testid="file-editor-language-server"
        data-state={status.kind}
      >
        <Button
          type="button"
          variant="ghost-muted"
          size="xs"
          aria-label={setupAriaLabel}
          title={title}
          className="max-w-full gap-1.5 px-1.5 text-ui-sm"
          onClick={() => openLanguageServerSettings(openSettingsTab)}
          data-testid="file-editor-language-server-setup"
        >
          {problem ? (
            <CircleAlertIcon className="size-3.5 shrink-0" aria-hidden="true" />
          ) : (
            <BracesIcon className="size-3.5 shrink-0" aria-hidden="true" />
          )}
          <span className="truncate">Set up language tools…</span>
        </Button>
      </span>
    );
  }
  return (
    <span
      className={cn(
        "ml-2 flex min-w-0 max-w-[26rem] items-center gap-1.5 overflow-hidden text-ui-sm",
        problem ? "text-destructive" : "text-foreground-subtle",
      )}
      data-testid="file-editor-language-server"
      data-state={status.kind}
      title={title}
    >
      {status.kind === "connecting" ? (
        <LoaderIcon className="size-3 shrink-0 animate-spin" aria-hidden />
      ) : problem ? (
        <CircleAlertIcon className="size-3 shrink-0" aria-hidden />
      ) : (
        <BracesIcon className="size-3 shrink-0" aria-hidden />
      )}
      <span className="truncate">{displayText}</span>
    </span>
  );
}

/** Which provider and model receive code for AI completions, and the last completion's latency. */
export function CompletionStatusChip({
  status,
  onAllowRemote,
}: {
  status: CompletionStatus | null;
  onAllowRemote?: () => void | Promise<boolean>;
}) {
  if (!status || status.kind === "off") return null;
  const problem = status.kind === "unavailable" || status.kind === "error";
  const needsConsent = status.kind === "needs-consent";
  const latency =
    status.latencyMs !== undefined ? ` · completion in ${Math.round(status.latencyMs)} ms` : "";
  return (
    <span
      className={cn(
        "ml-2 flex min-w-0 max-w-64 items-center gap-1 overflow-hidden text-ui-sm",
        problem ? "text-destructive" : needsConsent ? "text-warning" : "text-foreground-subtle",
      )}
      data-testid="file-editor-completions"
      data-state={status.kind}
      title={
        status.kind === "ready"
          ? `AI completions send the code around the cursor to ${status.text}${latency}`
          : status.text
      }
    >
      <SparklesIcon className="size-3 shrink-0" aria-hidden />
      <span className="truncate">
        {status.kind === "ready" ? `${status.text}${latency}` : status.text}
      </span>
      {needsConsent && status.providerId && onAllowRemote ? (
        <button
          type="button"
          className="shrink-0 rounded-sm border border-warning/60 px-1.5 text-ui-xs font-medium text-warning hover:bg-warning/10"
          aria-label={`Allow inline completion code to be sent to ${status.providerName ?? status.providerId}`}
          title="Review and allow sending cursor context to this provider"
          data-testid="file-editor-completions-allow"
          onClick={() => void onAllowRemote()}
        >
          Allow…
        </button>
      ) : null}
    </span>
  );
}

/**
 * Below the toolbar, so it stays readable in a narrow pane: why no language server runs in an
 * untrusted folder, and the explicit action that trusts it (specs/lsp.md, "Folder trust").
 */
export function LanguageServerTrustBanner({
  status,
  subtle = false,
  onTrustFolder,
  onDismiss,
}: {
  status: LanguageServerStatus | null;
  subtle?: boolean;
  onTrustFolder?: () => void;
  onDismiss?: () => void;
}) {
  if (status?.kind !== "untrusted") return null;
  const reason = status.text.trim() || "Folder not trusted — Language tools paused.";
  const compactReason = subtle
    ? "Language servers paused until this folder is trusted."
    : "Trust this folder to run its language server.";
  return (
    <div
      className={cn(
        "@container/editor-banner shrink-0 px-3",
        subtle
          ? "border-b border-border bg-surface/70 py-1"
          : "border-y border-warning bg-warning/10 py-1.5 dark:border-warning/85 dark:bg-warning/16",
      )}
      role="status"
      data-testid="file-editor-language-server-untrusted"
      data-tone={subtle ? "subtle" : "warning"}
    >
      <div
        className={cn(
          "flex flex-wrap items-center gap-x-2 gap-y-1",
          subtle ? "text-ui-xs text-foreground-subtle" : "text-ui-sm text-foreground",
        )}
      >
        <span className="inline-flex min-w-0 flex-1 items-center gap-1.5 leading-snug" title={reason}>
          <AlertTriangleIcon
            className={cn("size-3.5 shrink-0", subtle ? "text-foreground-subtle" : "text-warning")}
            aria-hidden="true"
          />
          {subtle ? (
            <span className="min-w-0 flex-1 truncate">{compactReason}</span>
          ) : (
            <>
              <span className="min-w-0 flex-1 @lg/editor-banner:hidden">{compactReason}</span>
              <span className="hidden min-w-0 flex-1 @lg/editor-banner:inline">{reason}</span>
            </>
          )}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {onTrustFolder ? (
            <Button
              type="button"
              variant="outline"
              size={subtle ? "xs" : "sm"}
              className={cn(
                subtle
                  ? "h-6 border-input-border bg-transparent px-2 text-foreground hover:bg-hover"
                  : "h-6 bg-card px-2 hover:bg-hover dark:bg-card dark:hover:bg-surface-hover",
              )}
              aria-label="Trust this folder and start language servers"
              title="Trust this folder and start language servers"
              onClick={onTrustFolder}
              data-testid="file-editor-language-server-trust"
            >
              Trust folder
            </Button>
          ) : null}
          {onDismiss ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className={cn(
                "text-foreground",
                subtle ? "hover:bg-hover" : "hover:bg-warning/20",
              )}
              aria-label="Dismiss trust notice"
              title="Dismiss for this session"
              onClick={onDismiss}
              data-testid="file-editor-language-server-dismiss"
            >
              <XIcon className="size-3.5" aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
