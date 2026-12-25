// Settings → What's new (specs/whats-new.md): the installed version and build and the release notes
// bundled with the app. Nothing is fetched when the page opens; Check for updates asks the signed
// release feed once per click (specs/manual-in-app-updates.md) and never installs anything.
import { useEffect, useState } from "react";
import type { WhatsNewInfo } from "@orvlet/shared/whats-new";
import type { UpdateFeedChannel } from "@orvlet/shared/release-feed";
import { MessageResponse } from "@/components/ai-elements/message.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { useOrvletStore } from "@/store/StoreProvider.js";
import { AutomaticUpdateCheckRow } from "@/settings/AutomaticUpdateCheckRow.js";
import { WhatsNewUpdatesRows } from "@/settings/WhatsNewUpdatesRows.js";
import { OpenSourceLicensesSection } from "@/settings/OpenSourceLicensesSection.js";

export const TID_WHATS_NEW = "settings-whats-new";
const RELEASES_URL = "https://github.com/PhilipJohnBasile/orvlet/releases";

function formatBuildTime(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;
  return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(parsed);
}

export function WhatsNewSection() {
  const platform = useOptionalPlatform();
  const { settings, update } = useSettings();
  const theme = useOrvletStore((state) => state.theme);
  const codePreviewSettings = useOrvletStore((state) => state.codePreviewSettings);
  const [info, setInfo] = useState<WhatsNewInfo | null>(null);
  const [failed, setFailed] = useState(false);
  const updateChannel = settings?.updateChannel ?? "stable";

  const saveUpdateChannel = (channel: UpdateFeedChannel) => {
    void update({ updateChannel: channel }).catch((error: unknown) => {
      logger.warn("[updates] saving the release channel failed", error);
    });
  };

  useEffect(() => {
    if (!platform?.getWhatsNew) return undefined;
    let disposed = false;
    platform
      .getWhatsNew()
      .then((next) => {
        if (!disposed) setInfo(next);
      })
      .catch((error: unknown) => {
        logger.warn("[whats-new] reading failed", error);
        if (!disposed) setFailed(true);
      });
    return () => {
      disposed = true;
    };
  }, [platform]);

  if (!platform?.getWhatsNew) {
    return (
      <div data-testid={TID_WHATS_NEW} className="space-y-3">
        <p className="text-ui-base text-foreground-subtle">Release notes are shown in the Orvlet desktop app.</p>
      </div>
    );
  }

  const rows: Array<[string, string | undefined]> = info
    ? [
        ["Version", info.version],
        ["Build", info.commit ? info.commit.slice(0, 12) : undefined],
        ["Built", formatBuildTime(info.buildTime)],
        ["Electron", info.electronVersion],
        ["Chromium", info.chromiumVersion],
        ["Node.js", info.nodeVersion],
      ]
    : [];

  return (
    <div data-testid={TID_WHATS_NEW} className="min-w-0 space-y-6">
      <div className="space-y-1">
        <p className="max-w-[70ch] text-ui-base leading-6 text-foreground-subtle">
          The version you are running and its release notes, read from this installation. Orvlet checks the signed
          release feed by itself at most once a day (you can turn that off) and when you click Check for updates;
          it never downloads or installs anything on its own, and you install a downloaded version yourself.
        </p>
      </div>
      {failed ? (
        <p className="text-ui-base text-destructive" role="alert">
          The version information could not be read.
        </p>
      ) : null}
      {info ? (
        <SettingsGroupCard>
          {rows
            .filter((row): row is [string, string] => Boolean(row[1]))
            .map(([label, value]) => (
              <SettingsRow
                key={label}
                label={label}
                controlLayout="wide"
                control={
                  <span className="min-w-0 text-right font-mono text-ui-base break-all text-foreground select-text">{value}</span>
                }
              />
            ))}
          {platform?.onUpdateAvailable ? <AutomaticUpdateCheckRow /> : null}
          <WhatsNewUpdatesRows
            platform={platform}
            channel={updateChannel}
            onChannelChange={saveUpdateChannel}
            onOpenReleases={() => void platform.openExternal(RELEASES_URL)}
          />
        </SettingsGroupCard>
      ) : null}
      {info?.notes ? (
        <div className="min-w-0 space-y-2" data-testid="settings-whats-new-notes">
          <h3 className="text-ui-lg font-medium text-foreground">
            Release notes
            <span data-settings-page-index-ignore=""> for {info.notes.version}</span>
          </h3>
          {!info.notes.matchesInstalledVersion ? (
            <p className="text-ui-base text-foreground-subtle">
              This installation has no notes for version {info.version}; these are the newest notes it includes.
            </p>
          ) : null}
          <div className="border-t border-border pt-3">
            <MessageResponse className="min-w-0 break-words" theme={theme} codePreviewSettings={codePreviewSettings}>
              {info.notes.markdown}
            </MessageResponse>
          </div>
        </div>
      ) : info?.notesProblem ? (
        <p className="text-ui-base text-foreground-subtle">{info.notesProblem}</p>
      ) : null}
      <OpenSourceLicensesSection />
    </div>
  );
}
