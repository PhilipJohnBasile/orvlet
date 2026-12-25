/* oxlint-disable eslint(max-lines) -- Keep the optional agent PiP action in the shared browser toolbar menu. */
import type { FormEvent, ReactNode } from "react";
import {
  Bug,
  ChevronLeft,
  ChevronRight,
  Ellipsis,
  ExternalLink,
  Globe,
  LoaderIcon,
  MonitorSmartphone,
  MessageSquarePlus,
  MousePointerClick,
  Paintbrush,
  PenLine,
  PictureInPicture2,
  RefreshCw,
  TriangleAlertIcon,
} from "lucide-react";
import {
  TID_BROWSER_ADDRESS_INPUT,
  TID_BROWSER_BACK_BUTTON,
  TID_BROWSER_COMMENT_BUTTON,
  TID_BROWSER_LIVE_CSS_BUTTON,
  TID_BROWSER_DEVTOOLS_BUTTON,
  TID_BROWSER_ELEMENT_PICKER_BUTTON,
  TID_BROWSER_FORWARD_BUTTON,
  TID_BROWSER_LOAD_ERROR,
  TID_BROWSER_LOAD_ERROR_CERT_HINT,
  TID_BROWSER_MORE_BUTTON,
  TID_BROWSER_OPEN_EXTERNAL_ITEM,
  TID_BROWSER_REFRESH_BUTTON,
  TID_BROWSER_RESPONSIVE_BUTTON,
} from "@orvlet/shared";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { cn } from "@/components/lib/utils.js";
import { BrowserAddressInput } from "@/browser-use/BrowserAddressInput.js";
import {
  isDefaultBrowserOpenableUrl,
  type BrowserGuestFailure,
  type BrowserState,
} from "@/embeddedBrowserHelpers.js";

export function BrowserToolbar({
  addressValue,
  browserState,
  formatMessage,
  onAddressChange,
  onGoBack,
  onGoForward,
  onOpenExternal,
  onOpenDevTools,
  onPickElement,
  onReload,
  onToggleResponsiveMode,
  onSubmit,
  isElementPickerActive,
  isResponsiveMode,
  onAnnotatePage,
  onComment,
  isCommentActive = false,
  onToggleLiveCss,
  isLiveCssOpen = false,
  onPictureInPicture,
  onPickAddressSuggestion,
  menuExtras,
}: {
  addressValue: string;
  browserState: BrowserState;
  formatMessage: (descriptor: { id: string }) => string;
  onAddressChange: (value: string) => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onOpenExternal: () => void;
  onOpenDevTools: () => void;
  onPickElement: () => void;
  onReload: () => void;
  onToggleResponsiveMode: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  isElementPickerActive: boolean;
  isResponsiveMode: boolean;
  /** Annotate page (specs/task-quick-actions.md §10); absent where the window cannot be captured. */
  onAnnotatePage?: () => void;
  /** Page comments and live CSS (specs/browser-use.md, "Pick element, page comments and live CSS"). */
  onComment?: () => void;
  isCommentActive?: boolean;
  onToggleLiveCss?: () => void;
  isLiveCssOpen?: boolean;
  /** Opens or closes the selected attached agent browser tab's floating preview. */
  onPictureInPicture?: () => void;
  /** The user chose an address-bar suggestion from the browser's own history (row 1800). */
  onPickAddressSuggestion?: (entry: import("@orvlet/shared").BrowserHistoryEntry) => void;
  /** Extra pane-menu items (keep cookies, auto-verify). */
  menuExtras?: ReactNode;
}) {
  return (
    <form
      onSubmit={(event) =>
        (() => onSubmit(event))()
      }
      className="@container/browser-bar flex h-11 min-w-0 items-center gap-1 overflow-hidden border-b border-border px-2"
    >
      <BrowserIconButton
        icon={<ChevronLeft className="h-4 w-4" />}
        title={formatMessage({ id: "browser.back" })}
        disabled={!browserState.canGoBack}
        dataTestId={TID_BROWSER_BACK_BUTTON}
        onClick={onGoBack}
      />
      <BrowserIconButton
        icon={<ChevronRight className="h-4 w-4" />}
        title={formatMessage({ id: "browser.forward" })}
        disabled={!browserState.canGoForward}
        dataTestId={TID_BROWSER_FORWARD_BUTTON}
        onClick={onGoForward}
      />
      <BrowserIconButton
        icon={<RefreshCw className={`h-4 w-4 ${browserState.isLoading ? "animate-spin" : ""}`} />}
        title={formatMessage({ id: "browser.reload" })}
        disabled={!browserState.isReady}
        dataTestId={TID_BROWSER_REFRESH_BUTTON}
        onClick={onReload}
      />
      <BrowserAddressInput
        value={addressValue}
        testId={TID_BROWSER_ADDRESS_INPUT}
        onChange={onAddressChange}
        onPickSuggestion={onPickAddressSuggestion}
        placeholder={formatMessage({ id: "browser.addressPlaceholder" })}
      />
      <BrowserIconButton
        icon={<MonitorSmartphone className="h-4 w-4" />}
        title={formatMessage({
          id: isResponsiveMode ? "browser.responsive.exit" : "browser.responsive.enter",
        })}
        disabled={false}
        dataTestId={TID_BROWSER_RESPONSIVE_BUTTON}
        onClick={onToggleResponsiveMode}
        active={isResponsiveMode}
        pressed={isResponsiveMode}
        className="@max-[640px]/browser-bar:hidden"
      />
      <BrowserIconButton
        icon={<MousePointerClick className="h-4 w-4" />}
        title={formatMessage({
          id: isElementPickerActive
            ? "browser.elementPicker.cancel"
            : "browser.elementPicker.start",
        })}
        disabled={!browserState.isReady}
        dataTestId={TID_BROWSER_ELEMENT_PICKER_BUTTON}
        onClick={onPickElement}
        active={isElementPickerActive}
        className="@max-[640px]/browser-bar:hidden"
      />
      {onComment ? (
        <BrowserIconButton
          icon={<MessageSquarePlus className="h-4 w-4" />}
          title={formatMessage({ id: isCommentActive ? "browser.comments.cancel" : "browser.comments.start" })}
          disabled={!browserState.isReady}
          dataTestId={TID_BROWSER_COMMENT_BUTTON}
          onClick={onComment}
          active={isCommentActive}
          className="@max-[640px]/browser-bar:hidden"
        />
      ) : null}
      {onToggleLiveCss ? (
        <BrowserIconButton
          icon={<Paintbrush className="h-4 w-4" />}
          title={formatMessage({ id: isLiveCssOpen ? "browser.liveCss.close" : "browser.liveCss.open" })}
          disabled={!browserState.isReady}
          dataTestId={TID_BROWSER_LIVE_CSS_BUTTON}
          onClick={onToggleLiveCss}
          active={isLiveCssOpen}
          pressed={isLiveCssOpen}
          className="@max-[640px]/browser-bar:hidden"
        />
      ) : null}
      <BrowserToolbarMoreMenu
        canOpenExternal={
          browserState.isReady && isDefaultBrowserOpenableUrl(browserState.currentUrl)
        }
        canOpenDevTools={browserState.isReady}
        formatMessage={formatMessage}
        onOpenExternal={onOpenExternal}
        onOpenDevTools={onOpenDevTools}
        canAnnotatePage={browserState.isReady}
        onAnnotatePage={onAnnotatePage}
        onPictureInPicture={onPictureInPicture}
        onToggleResponsiveMode={onToggleResponsiveMode}
        isResponsiveMode={isResponsiveMode}
        onPickElement={onPickElement}
        isElementPickerActive={isElementPickerActive}
        onComment={onComment}
        isCommentActive={isCommentActive}
        onToggleLiveCss={onToggleLiveCss}
        isLiveCssOpen={isLiveCssOpen}
        menuExtras={menuExtras}
      />
    </form>
  );
}

function BrowserToolbarMoreMenu({
  canOpenDevTools,
  canOpenExternal,
  formatMessage,
  onOpenDevTools,
  onOpenExternal,
  canAnnotatePage,
  onAnnotatePage,
  onPictureInPicture,
  onToggleResponsiveMode,
  isResponsiveMode,
  onPickElement,
  isElementPickerActive,
  onComment,
  isCommentActive,
  onToggleLiveCss,
  isLiveCssOpen,
  menuExtras,
}: {
  menuExtras?: ReactNode;
  canOpenDevTools: boolean;
  canOpenExternal: boolean;
  formatMessage: (descriptor: { id: string }) => string;
  onOpenDevTools: () => void;
  onOpenExternal: () => void;
  canAnnotatePage: boolean;
  onAnnotatePage?: () => void;
  onPictureInPicture?: () => void;
  onToggleResponsiveMode: () => void;
  isResponsiveMode: boolean;
  onPickElement: () => void;
  isElementPickerActive: boolean;
  onComment?: () => void;
  isCommentActive?: boolean;
  onToggleLiveCss?: () => void;
  isLiveCssOpen?: boolean;
}) {
  const moreLabel = formatMessage({ id: "browser.more" });
  return (
    <DropdownMenu>
      <ControlHintTooltip title={moreLabel}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            size="icon-md"
            variant="ghost"
            aria-label={moreLabel}
            data-testid={TID_BROWSER_MORE_BUTTON}
          >
            <Ellipsis className="size-4" />
          </Button>
        </DropdownMenuTrigger>
      </ControlHintTooltip>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuItem onSelect={onToggleResponsiveMode}>
          <MonitorSmartphone className="size-4" />
          <span>{formatMessage({ id: isResponsiveMode ? "browser.responsive.exit" : "browser.responsive.enter" })}</span>
        </DropdownMenuItem>
        <DropdownMenuItem disabled={!canOpenDevTools} onSelect={onPickElement}>
          <MousePointerClick className="size-4" />
          <span>{formatMessage({ id: isElementPickerActive ? "browser.elementPicker.cancel" : "browser.elementPicker.start" })}</span>
        </DropdownMenuItem>
        {onComment ? (
          <DropdownMenuItem disabled={!canOpenDevTools} onSelect={onComment}>
            <MessageSquarePlus className="size-4" />
            <span>{formatMessage({ id: isCommentActive ? "browser.comments.cancel" : "browser.comments.start" })}</span>
          </DropdownMenuItem>
        ) : null}
        {onToggleLiveCss ? (
          <DropdownMenuItem disabled={!canOpenDevTools} onSelect={onToggleLiveCss}>
            <Paintbrush className="size-4" />
            <span>{formatMessage({ id: isLiveCssOpen ? "browser.liveCss.close" : "browser.liveCss.open" })}</span>
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem
          data-testid={TID_BROWSER_OPEN_EXTERNAL_ITEM}
          disabled={!canOpenExternal}
          onSelect={onOpenExternal}
        >
          <ExternalLink className="size-4" />
          <span>{formatMessage({ id: "browser.openExternal" })}</span>
        </DropdownMenuItem>
        <DropdownMenuItem
          data-testid={TID_BROWSER_DEVTOOLS_BUTTON}
          disabled={!canOpenDevTools}
          onSelect={onOpenDevTools}
        >
          <Bug className="size-4" />
          <span>{formatMessage({ id: "browser.devtools" })}</span>
        </DropdownMenuItem>
        {onAnnotatePage ? (
          <DropdownMenuItem
            data-testid="browser-annotate-page"
            disabled={!canAnnotatePage}
            onSelect={onAnnotatePage}
          >
            <PenLine className="size-4" />
            <span>{formatMessage({ id: "taskQuickActions.annotatePage" })}</span>
          </DropdownMenuItem>
        ) : null}
        {onPictureInPicture ? (
          <DropdownMenuItem
            data-testid="browser-picture-in-picture"
            disabled={!canOpenDevTools}
            onSelect={onPictureInPicture}
          >
            <PictureInPicture2 className="size-4" />
            <span>{formatMessage({ id: "browser.pictureInPicture.toggle" })}</span>
          </DropdownMenuItem>
        ) : null}
        {menuExtras}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function BrowserEmptyState({
  browserState,
  formatMessage,
  isGuestStarting = !browserState.isReady,
}: {
  browserState: BrowserState;
  formatMessage: (descriptor: { id: string }) => string;
  isGuestStarting?: boolean;
}) {
  return (
    <div className="absolute inset-0 z-10 flex items-start justify-start bg-background px-6 pt-8">
      <div className="flex max-w-sm flex-col items-start gap-3 text-left">
        <div className="flex size-9 items-center justify-center rounded-md border border-border bg-card text-foreground-subtle">
          {isGuestStarting ? (
            <LoaderIcon className="size-4 animate-spin" aria-hidden="true" />
          ) : (
            <Globe className="size-4" aria-hidden="true" />
          )}
        </div>
        <div className="flex flex-col gap-1">
          <h3 className="text-ui-base font-medium text-foreground">
            No page open
          </h3>
          <p className="text-ui-sm text-foreground-subtle">
            {formatMessage({ id: "browser.empty" })}
          </p>
        </div>
      </div>
    </div>
  );
}

/**
 * The page can be read when it fails.
 *
 * Electron of `<webview>` not carrying Chrome Security plugins, refused navigation falls only to one empty
 * chrome-error Page: The Past errorMessage Only write in state No rendering consumers, the empty position is simultaneously shut down,
 * The user ultimately only sees pure black. certificate failure additional gives release instructions, avoiding the user’s failure.
 */
export function BrowserLoadErrorState({
  errorMessage,
  formatMessage,
  isCertificateError,
  onRetry,
}: {
  errorMessage: string;
  formatMessage: (descriptor: { id: string }, values?: Record<string, number | string>) => string;
  isCertificateError: boolean;
  onRetry: () => void;
}) {
  return (
    <div
      data-testid={TID_BROWSER_LOAD_ERROR}
      className="absolute inset-0 z-10 flex items-center justify-center bg-background px-6"
    >
      <div className="flex max-w-sm flex-col items-center pb-10 text-center">
        <TriangleAlertIcon className="mb-6 size-16 text-warning opacity-60" />
        <h3 className="text-ui-base font-medium text-foreground">
          {formatMessage({
            id: isCertificateError ? "browser.loadError.certTitle" : "browser.loadError.title",
          })}
        </h3>
        <p className="mt-2 font-mono text-ui-sm break-all text-foreground-subtlest">
          {errorMessage}
        </p>
        {isCertificateError ? (
          <p
            data-testid={TID_BROWSER_LOAD_ERROR_CERT_HINT}
            className="mt-3 text-ui-base text-foreground-subtle"
          >
            {formatMessage({ id: "browser.loadError.certHint" })}
          </p>
        ) : null}
        <Button type="button" variant="outline" className="mt-6" onClick={onRetry}>
          <RefreshCw className="size-4" />
          {formatMessage({ id: "browser.loadError.retry" })}
        </Button>
      </div>
    </div>
  );
}

/** guest The image is taken by the host when the start fails; automatic rebuilding will form a failure cycle and therefore only provide a clear re-examination. */
export function BrowserGuestFailureState({
  formatMessage,
  guestFailure,
  onRetry,
}: {
  formatMessage: (descriptor: { id: string }, values?: Record<string, number | string>) => string;
  guestFailure: BrowserGuestFailure;
  onRetry: () => void;
}) {
  return (
    <div className="absolute inset-0 z-10 flex items-center justify-center bg-background px-6">
      <div className="flex max-w-sm flex-col items-center pb-10 text-center">
        <TriangleAlertIcon className="mb-6 size-16 text-warning opacity-60" />
        <h3 className="text-ui-base font-medium text-foreground">
          {formatMessage({ id: "browser.guestFailed.title" })}
        </h3>
        <p className="mt-2 text-ui-base text-foreground-subtle">
          {formatMessage({ id: "browser.guestFailed.description" })}
        </p>
        <p className="mt-2 font-mono text-ui-sm text-foreground-subtlest">
          {formatMessage(
            { id: "browser.guestFailed.detail" },
            { exitCode: guestFailure.exitCode, reason: guestFailure.reason },
          )}
        </p>
        <Button type="button" variant="outline" className="mt-6" onClick={onRetry}>
          <RefreshCw className="size-4" />
          {formatMessage({ id: "browser.guestFailed.retry" })}
        </Button>
      </div>
    </div>
  );
}

function BrowserIconButton({
  dataTestId,
  disabled,
  icon,
  onClick,
  title,
  active = false,
  pressed,
  className,
}: {
  dataTestId: string;
  disabled: boolean;
  icon: ReactNode;
  onClick: () => void;
  title: string;
  active?: boolean;
  pressed?: boolean;
  className?: string;
}) {
  return (
    <ControlHintTooltip title={title}>
      <Button
        type="button"
        size="icon-md"
        variant={active ? "secondary" : "ghost"}
        aria-label={title}
        aria-pressed={pressed}
        data-testid={dataTestId}
        disabled={disabled}
        className={cn(
          "text-foreground-subtle hover:text-foreground disabled:text-foreground-subtle/85 disabled:opacity-100",
          active && "text-foreground",
          className,
        )}
        onClick={onClick}
      >
        {icon}
      </Button>
    </ControlHintTooltip>
  );
}
