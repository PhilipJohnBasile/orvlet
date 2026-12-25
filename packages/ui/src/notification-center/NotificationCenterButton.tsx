// Bell button and panel of the window's notification center (specs/notification-center.md).
import { useEffect, useMemo } from "react";
import {
  BellIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
} from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { resolveStoredNotificationPreferences } from "@/lib/notificationPreferencesSeed.js";
import { formatTaskRelativeTime } from "@/lib/taskListItemPresentation.js";
import { useShortcutCommandLabel } from "@/shortcuts/useShortcutBindings.js";
import { useOrvletStore } from "@/store/StoreProvider.js";
import {
  countUnreadNotifications,
  formatUnreadBadge,
  useNotificationCenterStore,
  type NotificationCenterEntry,
} from "@/notification-center/notificationCenterStore.js";
import { requestOpenTaskFromNotification } from "@/notification-center/notificationOpenRequest.js";

/** Keeps the center's filters equal to the notification settings (master switch and levels). */
export function useNotificationCenterPreferencesSync(): void {
  const enabled = useOrvletStore((state) => state.notificationEnabled);
  const { settings } = useSettings();
  const stored = settings?.notificationPreferences;
  useEffect(() => {
    const preferences = resolveStoredNotificationPreferences(stored);
    useNotificationCenterStore
      .getState()
      .setFilters({ enabled, levels: { ...preferences.levels } });
  }, [enabled, stored]);
}

function EntryIcon({ kind }: { kind: NotificationCenterEntry["kind"] }) {
  const className = "mt-0.5 size-4 shrink-0";
  if (kind === "completed")
    return <CircleCheckIcon aria-hidden="true" className={cn(className, "text-success")} />;
  if (kind === "failed")
    return <CircleAlertIcon aria-hidden="true" className={cn(className, "text-destructive")} />;
  if (kind === "permission_request")
    return <ShieldQuestionIcon aria-hidden="true" className={className} />;
  return <MessageCircleQuestionIcon aria-hidden="true" className={className} />;
}

export function NotificationCenterButton() {
  const { intl } = useOrvletIntl();
  useNotificationCenterPreferencesSync();
  const entries = useNotificationCenterStore((state) => state.entries);
  const open = useNotificationCenterStore((state) => state.open);
  const setOpen = useNotificationCenterStore((state) => state.setOpen);
  const markRead = useNotificationCenterStore((state) => state.markRead);
  const markAllRead = useNotificationCenterStore((state) => state.markAllRead);
  const clear = useNotificationCenterStore((state) => state.clear);
  const shortcut = useShortcutCommandLabel("openNotificationCenter");
  const unread = useMemo(() => countUnreadNotifications(entries), [entries]);
  const title = intl.formatMessage({ id: "notificationCenter.title" });
  const ariaLabel = intl.formatMessage({ id: "notificationCenter.buttonLabel" }, { count: unread });

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <span className="relative inline-flex">
          <ControlHintTooltip
            disableHoverableContent
            title={title}
            shortcut={shortcut}
            side="bottom"
            open={open ? false : undefined}
          >
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size={unread > 0 ? "default" : "icon-md"}
                className={cn(
                  "[app-region:no-drag] transition-colors",
                  unread > 0 && "h-7 gap-1.5 px-2",
                )}
                aria-label={ariaLabel}
                data-testid="notification-center-button"
              >
                <BellIcon className="size-4 shrink-0" />
                {unread > 0 ? (
                  <span
                    aria-hidden="true"
                    data-testid="notification-center-badge"
                    className="inline-flex min-w-5 items-center justify-center rounded-sm bg-primary/8 px-1.5 py-0.5 text-ui-xs font-medium leading-none tabular-nums text-brand dark:bg-primary/16"
                  >
                    {formatUnreadBadge(unread)}
                  </span>
                ) : null}
              </Button>
            </PopoverTrigger>
          </ControlHintTooltip>
        </span>
      </PopoverAnchor>
      <PopoverContent
        align="start"
        sideOffset={6}
        className="w-88 gap-0 p-0"
        data-testid="notification-center-panel"
        aria-label={title}
      >
        <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3.5 py-2.5">
          <div className="flex items-center gap-2">
            <span className="text-ui-base font-medium text-foreground">{title}</span>
            {unread > 0 ? (
              <span className="rounded-sm bg-primary/8 px-1.5 py-0.5 text-ui-xs font-medium leading-none tabular-nums text-brand dark:bg-primary/16">
                {formatUnreadBadge(unread)}
              </span>
            ) : null}
          </div>
          <span className="flex items-center gap-0.5">
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-ui-sm"
              disabled={unread === 0}
              onClick={markAllRead}
              data-testid="notification-center-mark-all-read"
            >
              {intl.formatMessage({ id: "notificationCenter.markAllRead" })}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-ui-sm"
              disabled={entries.length === 0}
              onClick={clear}
              data-testid="notification-center-clear"
            >
              {intl.formatMessage({ id: "notificationCenter.clear" })}
            </Button>
          </span>
        </div>
        {entries.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 px-6 py-8 text-center">
            <span className="flex size-10 items-center justify-center rounded-full bg-surface text-foreground-subtle">
              <BellIcon className="size-4.5" aria-hidden="true" />
            </span>
            <p className="text-ui-base font-medium text-foreground">
              {intl.formatMessage({ id: "notificationCenter.empty" })}
            </p>
            <p className="max-w-[26ch] text-ui-sm leading-relaxed text-foreground-subtle">
              Approvals, finished agent runs, and mentions appear here.
            </p>
          </div>
        ) : (
          <ul className="max-h-96 divide-y divide-border/50 overflow-y-auto p-1.5" role="list">
            {entries.map((entry) => (
              <li key={entry.id}>
                <button
                  type="button"
                  data-testid="notification-center-entry"
                  data-read={entry.read ? "true" : "false"}
                  className={cn(
                    "flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-menu-hover focus-visible:bg-menu-hover",
                    !entry.read && "bg-surface/50",
                  )}
                  onClick={() => {
                    markRead(entry.id);
                    setOpen(false);
                    requestOpenTaskFromNotification(entry.taskId);
                  }}
                >
                  <EntryIcon kind={entry.kind} />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline justify-between gap-2">
                      <span
                        className={cn("truncate text-ui-base text-foreground", !entry.read && "font-medium")}
                      >
                        {entry.title}
                      </span>
                      <span className="shrink-0 text-ui-xs tabular-nums text-foreground-subtlest">
                        {formatTaskRelativeTime(entry.createdAt, intl)}
                      </span>
                    </span>
                    <span className="mt-0.5 line-clamp-2 text-ui-sm leading-snug text-foreground-subtle">
                      {entry.body}
                    </span>
                  </span>
                  {entry.read ? null : (
                    <span
                      aria-label={intl.formatMessage({ id: "notificationCenter.unread" })}
                      className="mt-1.5 size-2 shrink-0 rounded-full bg-primary"
                    />
                  )}
                </button>
              </li>
            ))}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  );
}
