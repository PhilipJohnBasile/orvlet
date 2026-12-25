/**
 * ChatErrorBanner — component errors
 *
 * Shows Orvlet Agent errors with a link to traceId for easy checking.
 */
import { useIssueReporter } from "@/hooks/useIssueReporter.js";
import {
  getProviderBusinessErrorMessageId,
  isSuspiciousEmptyModelResultMessage,
} from "@/lib/providerBusinessError.js";
import type { OrvletUiError } from "@/lib/orvletUiError.js";
import {
  MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE_ERROR_CODE,
  MEDIA_BUDGET_CURRENT_IMAGE_TOO_LARGE_ERROR_CODE,
  MEDIA_BUDGET_CURRENT_VIDEO_TOO_LARGE_ERROR_CODE,
  TID_CHAT_ERROR_BANNER,
  TID_CHAT_ERROR_DETAILS_BUTTON,
  TID_CHAT_ERROR_HOOK_ICON,
} from "@orvlet/shared";
import { AnchorIcon, CopyIcon, InfoIcon, TriangleAlert, X } from "lucide-react";
import { useState } from "react";
import { cn } from "./components/lib/utils.js";
import { Button } from "./components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "./components/ui/dialog.js";
import { toast } from "./components/ui/toast.js";
import type { IntlInstance } from "./i18n/IntlProvider.js";
import { useOrvletIntl } from "./i18n/IntlProvider.js";

const HISTORICAL_MODEL_UNAVAILABLE_MESSAGES = [
  "Models used in history missions are no longer available",
  "The model used by this historical task is no longer available",
];

const LOCALIZED_ERROR_CODES = new Set([
  "TASK_OWNED_BY_OTHER_HOST",
  "STALE_TASK_OWNER_COMMAND",
  "NO_ACTIVE_TASK_OWNER",
  "OWNER_COMMAND_FAILED",
  MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE_ERROR_CODE,
  MEDIA_BUDGET_CURRENT_IMAGE_TOO_LARGE_ERROR_CODE,
  MEDIA_BUDGET_CURRENT_VIDEO_TOO_LARGE_ERROR_CODE,
  // Service error messages come from the backend, not from the UI language source.
  // Historical task models don't need stable-code localization, which avoids Chinese tips appearing in an English interface.
  "ORVLET_RUNTIME_MODEL_UNAVAILABLE",
]);

const MODEL_CONFIG_MISSING_CODES = new Set([
  "model_config_missing",
  "MODEL_CONFIG_MISSING",
  "ModelConfigMissing",
]);

export function isModelConfigMissingError(error: Pick<OrvletUiError, "code" | "message">): boolean {
  // During the startup gap before the desktop model registry finishes syncing, the agent can fall
  // back to the CLI config and throw `Model config is missing`. The real cause is that no model is
  // currently available, and CLI config paths should not be exposed to desktop users. Match only
  // structured error codes so generic UNKNOWN/SEND_FAILED messages containing similar text are not
  // misclassified and do not hide copy/feedback/diagnostic actions.
  return Boolean(error.code && MODEL_CONFIG_MISSING_CODES.has(error.code));
}

export function resolveChatErrorBannerDisplayMessage(
  error: OrvletUiError,
  intl: IntlInstance,
): string {
  if (isModelConfigMissingError(error)) {
    return intl.formatMessage({ id: "chat.error.noAvailableModel" });
  }

  const providerBusinessCode = error.code;
  const providerBusinessMessageId = getProviderBusinessErrorMessageId(providerBusinessCode);
  if (providerBusinessMessageId) {
    return intl.formatMessage({ id: providerBusinessMessageId });
  }

  if (isSuspiciousEmptyModelResultMessage(error.message)) {
    return intl.formatMessage({ id: "orvlet.error.modelSuspiciousEmpty" });
  }

  return error.code && LOCALIZED_ERROR_CODES.has(error.code)
    ? intl.formatMessage({ id: `orvlet.error.${error.code}` })
    : error.message;
}

export function shouldSuppressChatErrorBanner(
  error: Pick<OrvletUiError, "code" | "message">,
): boolean {
  // Only suppress historical-session recovery notices when the original model is gone; errors during
  // active sends or drafts must stay visible, otherwise removing a model from the registry would leave
  // the user with no actionable feedback.
  return Boolean(
    error.code === "ORVLET_RUNTIME_MODEL_UNAVAILABLE" &&
    HISTORICAL_MODEL_UNAVAILABLE_MESSAGES.some((message) => error.message.includes(message)),
  );
}

export function ChatErrorBanner({
  error,
  onRetry,
  retryLabel,
  retryDisabled,
  onDismiss,
  onOpenModelSettings,
  providerRequestId: latestRoundRequestId,
}: {
  /** The provider's request id of the latest model request, to quote in support requests. */
  providerRequestId?: string;
  error: OrvletUiError;
  onRetry?: () => void;
  retryLabel?: string;
  retryDisabled?: boolean;
  onDismiss?: () => void;
  onOpenModelSettings?: () => void;
}) {
  const { intl } = useOrvletIntl();
  // A rejected request has no completed debug round; its error detail carries the id instead.
  const providerRequestId =
    /\bprovider_request_id=(\S+)/u.exec(error.detail ?? "")?.[1] ?? latestRoundRequestId;
  const openIssue = useIssueReporter();
  const [detailsDialogOpen, setDetailsDialogOpen] = useState(false);
  const actionButtonClassName = "shrink-0";
  const iconButtonClassName = "shrink-0";
  const localizedErrorMessage = resolveChatErrorBannerDisplayMessage(error, intl);
  const modelConfigMissing = isModelConfigMissingError(error);
  const hookBlocked = error.code === "fault.runtime.hookBlocked";
  if (shouldSuppressChatErrorBanner(error)) {
    return null;
  }

  const handleOpenFeedback = async () => {
    openIssue();
    toast(intl.formatMessage({ id: "chat.error.feedbackOpened" }));
  };

  const handleCopyError = async () => {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
      toast(
        intl.formatMessage({ id: "chat.error.copyFailed" }, { error: "clipboard-unavailable" }),
      );
      return;
    }

    try {
      // Previously only the TraceID could be copied, leaving developers without the full error context.
      // Copy the summary, TraceID, and details together so users can share a complete error report.
      await navigator.clipboard.writeText(
        buildErrorCopyText({
          message: localizedErrorMessage,
          detail: error.detail,
          traceId: error.traceId,
          providerRequestId,
          formatMessage: (id: string, values?: Record<string, string>) =>
            intl.formatMessage({ id }, values),
        }),
      );
      toast(intl.formatMessage({ id: "chat.error.copyFull.copied" }));
    } catch (copyError) {
      toast(
        intl.formatMessage(
          { id: "chat.error.copyFailed" },
          {
            error: copyError instanceof Error ? copyError.message : String(copyError),
          },
        ),
      );
    }
  };

  return (
    <div className="flex w-full justify-center">
      <div
        data-testid={TID_CHAT_ERROR_BANNER}
        data-error-code={error.code}
        className={cn(
          "w-full flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2",
          modelConfigMissing
            ? "border-warning/72 bg-[color-mix(in_srgb,var(--color-card)_92%,var(--color-warning)_8%)] dark:border-warning/60 dark:bg-[color-mix(in_srgb,var(--color-card)_84%,var(--color-warning)_16%)]"
            : "border-border bg-card",
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2 text-ui-base text-foreground">
          {hookBlocked ? (
            <AnchorIcon
              aria-hidden="true"
              className="size-4 shrink-0"
              data-testid={TID_CHAT_ERROR_HOOK_ICON}
            />
          ) : modelConfigMissing ? (
            <TriangleAlert aria-hidden="true" className="size-4 shrink-0 text-warning" />
          ) : (
            <InfoIcon aria-hidden="true" className="size-4 shrink-0" />
          )}
          <div className="min-w-0 truncate font-medium">{localizedErrorMessage}</div>
          {providerRequestId ? (
            <div
              data-testid="chat-error-provider-request-id"
              className="shrink-0 truncate font-mono text-ui-xs text-foreground-subtle"
            >
              {intl.formatMessage({ id: "chat.error.providerRequestId" }, { id: providerRequestId })}
            </div>
          ) : null}
        </div>

        {modelConfigMissing && onOpenModelSettings ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onOpenModelSettings}
            className={actionButtonClassName}
          >
            {intl.formatMessage({ id: "chat.error.addModelProvider" })}
          </Button>
        ) : null}

        {!modelConfigMissing && error.detail ? (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={actionButtonClassName}
              data-testid={TID_CHAT_ERROR_DETAILS_BUTTON}
              onClick={() => {
                // Expanding long error details inline inside the banner pushed the message area and caused scroll jumps.
                // Using a dialog keeps the banner to a single-line summary and places full details in an overlay.
                setDetailsDialogOpen(true);
              }}
            >
              {intl.formatMessage({ id: "chat.error.expandDetails" })}
            </Button>
            <Dialog open={detailsDialogOpen} onOpenChange={setDetailsDialogOpen}>
              <DialogContent className="max-w-2xl">
                <DialogHeader>
                  <DialogTitle className="whitespace-pre-wrap">{localizedErrorMessage}</DialogTitle>
                  <DialogDescription>
                    {intl.formatMessage({ id: "chat.error.expandDetails" })}
                  </DialogDescription>
                </DialogHeader>
                <pre className="max-h-[60vh] overflow-auto rounded-xl border border-border bg-card px-3 py-2 text-ui-base whitespace-pre-wrap text-foreground-subtle">
                  {error.detail}
                </pre>
              </DialogContent>
            </Dialog>
          </>
        ) : null}

        {!modelConfigMissing ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              void handleCopyError();
            }}
            className={cn(actionButtonClassName, "gap-1.5")}
            aria-label={intl.formatMessage({ id: "chat.error.copyFull" })}
          >
            <CopyIcon className="size-3.5" />
            {intl.formatMessage({ id: "chat.error.copyFull" })}
          </Button>
        ) : null}

        {/* Avoid wrapping error-banner actions in Radix Tooltip's Popper/Slot state chain,
            which can trigger a React "Maximum update depth exceeded" loop when transient errors such as unavailable models mount. */}
        {!modelConfigMissing ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              void handleOpenFeedback();
            }}
            // Standardize all error-banner actions on the shared Button component so sizing,
            // focus rings, disabled states, and theming stay consistent across the banner.
            className={cn(actionButtonClassName)}
            aria-label={intl.formatMessage({ id: "chat.error.feedback" })}
            title={error.traceId}
          >
            {intl.formatMessage({ id: "chat.error.feedback" })}
          </Button>
        ) : null}

        {!modelConfigMissing && onRetry ? (
          <Button variant="outline" size="sm" onClick={onRetry} disabled={retryDisabled}>
            {retryLabel ?? intl.formatMessage({ id: "chat.error.retry" })}
          </Button>
        ) : null}

        {onDismiss ? (
          <Button
            type="button"
            variant={modelConfigMissing ? "ghost-muted" : "outline"}
            size="icon-sm"
            onClick={onDismiss}
            className={cn(iconButtonClassName)}
            title={modelConfigMissing ? "Dismiss warning" : intl.formatMessage({ id: "chat.error.dismiss" })}
            aria-label={modelConfigMissing ? "Dismiss warning" : intl.formatMessage({ id: "chat.error.dismiss" })}
          >
            <X className="size-4" />
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function buildErrorCopyText({
  message,
  detail,
  traceId,
  providerRequestId,
  formatMessage,
}: {
  message: string;
  detail?: string;
  traceId?: string;
  providerRequestId?: string;
  formatMessage: (id: string, values?: Record<string, string>) => string;
}) {
  return [
    formatMessage("feedback.submit.template.section.copyErrorHeading"),
    "",
    formatMessage("feedback.submit.template.section.errorSummary"),
    message,
    "",
    traceId ? formatMessage("feedback.submit.template.section.errorTraceId", { traceId }) : null,
    providerRequestId
      ? formatMessage("chat.error.providerRequestId", { id: providerRequestId })
      : null,
    detail
      ? ["", formatMessage("feedback.submit.template.section.errorDetail"), detail].join("\n")
      : null,
  ]
    .filter((line): line is string => line != null)
    .join("\n");
}
