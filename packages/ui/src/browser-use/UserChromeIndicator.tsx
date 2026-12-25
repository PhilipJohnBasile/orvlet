// Visible indicator while the agent can drive the user's Chrome (specs/browser-use.md, "Your Chrome").
import { useState } from "react";
import { GlobeLock } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover.js";
import { DesktopTopOverlayActionButton } from "@/DesktopTopOverlayActionButton.js";
import { useUserChromeStatus } from "@/browser-use/useUserChromeStatus.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

export function UserChromeIndicator() {
  const { intl } = useOrvletIntl();
  const chrome = useUserChromeStatus();
  const [open, setOpen] = useState(false);
  if (chrome.status?.state !== "connected") return null;
  const title = intl.formatMessage({ id: "browser.userChrome.indicator" });

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <span className="relative inline-flex" data-testid="user-chrome-indicator">
          <DesktopTopOverlayActionButton
            title={title}
            ariaLabel={title}
            testId="user-chrome-indicator-button"
            onClick={() => setOpen(!open)}
          >
            <GlobeLock className="size-4" />
          </DesktopTopOverlayActionButton>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute right-0.5 top-0.5 size-2 rounded-full bg-warning ring-2 ring-background"
          />
        </span>
      </PopoverAnchor>
      <PopoverContent align="start" className="w-72 gap-2 p-3" aria-label={title}>
        <div className="text-ui-base font-medium">{title}</div>
        <p className="text-ui-sm text-foreground-subtle">
          {intl.formatMessage(
            { id: "browser.userChrome.indicatorDescription" },
            { port: chrome.status.port ?? "" },
          )}
        </p>
        <Button
          variant="outline"
          size="sm"
          data-testid="user-chrome-indicator-disconnect"
          disabled={chrome.busy}
          onClick={() => {
            setOpen(false);
            void chrome.disconnect();
          }}
        >
          {intl.formatMessage({ id: "browser.userChrome.disconnect" })}
        </Button>
      </PopoverContent>
    </Popover>
  );
}
