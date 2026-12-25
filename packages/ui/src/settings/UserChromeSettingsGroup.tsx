// Settings → Browser Use → "Use my Chrome" (specs/browser-use.md, "Your Chrome").
import { useEffect, useState } from "react";
import { LoaderCircle } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { useUserChromeStatus } from "@/browser-use/useUserChromeStatus.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

function parsePort(value: string): number | null {
  const port = Number(value.trim());
  return Number.isInteger(port) && port >= 1024 && port <= 65_535 ? port : null;
}

export function UserChromeSettingsGroup() {
  const { intl } = useOrvletIntl();
  const t = (id: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id }, values);
  const { settings, update } = useSettings();
  const chrome = useUserChromeStatus();
  const [portText, setPortText] = useState("9222");
  const [confirmConnect, setConfirmConnect] = useState(false);
  const [siteText, setSiteText] = useState("");
  const [siteError, setSiteError] = useState<string | null>(null);
  const [extensionPairing, setExtensionPairing] = useState<{
    extensionDirectory: string;
    pairingCode: string;
    expiresAt: number;
  } | null>(null);

  const enabled = settings?.browserUseChromeEnabled === true;
  const status = chrome.status;
  const connected = status?.state === "connected";
  const connecting = chrome.busy || status?.state === "connecting";
  const port = parsePort(portText);

  useEffect(() => {
    if (connected) {
      setExtensionPairing(null);
      return;
    }
    if (!extensionPairing) return;
    const timer = setTimeout(() => setExtensionPairing(null), Math.max(0, extensionPairing.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [connected, extensionPairing]);

  if (!chrome.available) return null;

  const setEnabled = (next: boolean) => {
    if (!next) setExtensionPairing(null);
    void update({ browserUseChromeEnabled: next }).catch((error: unknown) => {
      logger.warn("[user-chrome] saving the setting failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };

  const stateText = connected
    ? t(
        status?.transport === "extension"
          ? "settings.browser.chrome.connectedExtension"
          : status?.launchedByOrvlet
            ? "settings.browser.chrome.connectedLaunched"
            : "settings.browser.chrome.connected",
        { port: status?.port ?? "" },
      )
    : connecting
      ? t("settings.browser.chrome.connecting")
      : status?.error
        ? t("settings.browser.chrome.failed", { error: status.error })
        : t("settings.browser.chrome.disconnected");

  return (
    <section className="space-y-3" data-testid="settings-user-chrome">
      <h3 className="text-ui-lg font-semibold text-foreground">
        {t("settings.browser.chrome.section")}
      </h3>
      <SettingsGroupCard>
        <SettingsRow
          label={t("settings.browser.chrome.title")}
          description={t("settings.browser.chrome.description")}
          control={
            <Switch
              aria-label={t("settings.browser.chrome.title")}
              checked={enabled}
              onCheckedChange={(checked) => setEnabled(checked)}
            />
          }
        />
        {enabled ? (
          <>
            <SettingsRow
              label={t("settings.browser.chrome.status")}
              description={<span data-testid="settings-user-chrome-status">{stateText}</span>}
              control={
                connected ? (
                  <Button
                    variant="outline"
                    size="lg"
                    data-testid="settings-user-chrome-disconnect"
                    onClick={() => void chrome.disconnect()}
                  >
                    {t("settings.browser.chrome.disconnect")}
                  </Button>
                ) : (
                  <Button
                    variant="outline"
                    size="lg"
                    disabled={connecting || !status?.executableFound}
                    data-testid="settings-user-chrome-launch"
                    onClick={() => void chrome.launch()}
                  >
                    {connecting ? (
                      <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                    ) : null}
                    {t("settings.browser.chrome.launch")}
                  </Button>
                )
              }
              detail={
                <div className="text-ui-base text-foreground-subtle">
                  {status?.executableFound === false
                    ? t("settings.browser.chrome.notFound")
                    : t("settings.browser.chrome.launchHint", {
                        folder: status?.profileDirectory ?? "",
                      })}
                </div>
              }
            />
            <SettingsRow
              label={t("settings.browser.chrome.extensionTitle")}
              description={
                <span className="space-y-2">
                  <span className="block">{t("settings.browser.chrome.extensionDescription")}</span>
                  {extensionPairing ? (
                    <>
                      <span className="block">
                        {t("settings.browser.chrome.extensionSteps", {
                          folder: extensionPairing.extensionDirectory,
                        })}
                      </span>
                      <textarea
                        aria-label={t("settings.browser.chrome.pairingCode")}
                        readOnly
                        value={extensionPairing.pairingCode}
                        className="min-h-20 w-full resize-y rounded-md border border-border bg-card px-2 py-1 font-mono text-ui-sm text-foreground"
                        data-testid="settings-user-chrome-pairing-code"
                        onFocus={(event) => event.currentTarget.select()}
                      />
                    </>
                  ) : null}
                </span>
              }
              control={
                <div className="flex flex-col items-end gap-2">
                  <Button
                    variant="outline"
                    size="lg"
                    disabled={connecting || connected}
                    data-testid="settings-user-chrome-pair-extension"
                    onClick={() => {
                      void chrome
                        .prepareExtension()
                        .then((pairing) => setExtensionPairing(pairing))
                        .catch((error: unknown) => {
                          logger.warn("[user-chrome] preparing extension pairing failed", {
                            error: error instanceof Error ? error.message : String(error),
                          });
                        });
                    }}
                  >
                    {chrome.busy ? (
                      <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
                    ) : null}
                    {t("settings.browser.chrome.extensionPair")}
                  </Button>
                  {extensionPairing && !connected ? (
                    <Button
                      variant="outline"
                      size="lg"
                      data-testid="settings-user-chrome-cancel-pairing"
                      onClick={() => {
                        setExtensionPairing(null);
                        void chrome.disconnect();
                      }}
                    >
                      {t("settings.browser.chrome.cancelPairing")}
                    </Button>
                  ) : null}
                </div>
              }
            />
            <SettingsRow
              label={t("settings.browser.chrome.sitesTitle")}
              description={
                <span className="space-y-2">
                  <span className="block">{t("settings.browser.chrome.sitesDescription")}</span>
                  {status?.identityId ? (
                    <span className="block" data-testid="settings-user-chrome-identity">
                      {t("settings.browser.chrome.identity", { id: status.identityId })}
                    </span>
                  ) : null}
                  {(status?.siteGrants ?? []).length === 0 ? (
                    <span className="block" data-testid="settings-user-chrome-no-sites">
                      {t("settings.browser.chrome.sitesNone")}
                    </span>
                  ) : (
                    <ul className="space-y-1" data-testid="settings-user-chrome-sites">
                      {(status?.siteGrants ?? []).map((site) => (
                        <li key={site} className="flex items-center justify-between gap-2">
                          <code className="font-mono text-ui-sm text-foreground">{site}</code>
                          <Button
                            variant="outline"
                            size="sm"
                            data-testid="settings-user-chrome-revoke-site"
                            onClick={() => void chrome.revokeSite(site)}
                          >
                            {t("settings.browser.chrome.siteRevoke")}
                          </Button>
                        </li>
                      ))}
                    </ul>
                  )}
                  {siteError ? (
                    <span className="block text-danger" role="alert">
                      {siteError}
                    </span>
                  ) : null}
                </span>
              }
              control={
                <div className="flex items-center gap-2">
                  <Input
                    aria-label={t("settings.browser.chrome.siteLabel")}
                    placeholder="https://example.com"
                    className="w-56"
                    value={siteText}
                    data-testid="settings-user-chrome-site-input"
                    onChange={(event) => setSiteText(event.target.value)}
                  />
                  <Button
                    variant="outline"
                    size="lg"
                    disabled={siteText.trim() === ""}
                    data-testid="settings-user-chrome-grant-site"
                    onClick={() => {
                      setSiteError(null);
                      void chrome
                        .grantSite(siteText)
                        .then(() => setSiteText(""))
                        .catch((error: unknown) =>
                          setSiteError(error instanceof Error ? error.message : String(error)),
                        );
                    }}
                  >
                    {t("settings.browser.chrome.siteGrant")}
                  </Button>
                </div>
              }
            />
            <SettingsRow
              label={t("settings.browser.chrome.connectTitle")}
              description={
                <span className="space-y-2">
                  <span className="block">{t("settings.browser.chrome.connectDescription")}</span>
                  {status?.launchCommand ? (
                    <code
                      className="block select-text break-all rounded-md bg-surface px-2 py-1 font-mono text-ui-sm text-foreground"
                      data-testid="settings-user-chrome-command"
                    >
                      {status.launchCommand}
                    </code>
                  ) : null}
                </span>
              }
              control={
                <div className="flex items-center gap-2">
                  <Input
                    aria-label={t("settings.browser.chrome.portLabel")}
                    inputMode="numeric"
                    className="w-20"
                    value={portText}
                    disabled={connecting || connected}
                    data-testid="settings-user-chrome-port"
                    aria-invalid={port === null}
                    onChange={(event) => setPortText(event.target.value)}
                  />
                  <Button
                    variant="outline"
                    size="lg"
                    disabled={connecting || connected || port === null}
                    data-testid="settings-user-chrome-connect"
                    onClick={() => setConfirmConnect(true)}
                  >
                    {t("settings.browser.chrome.connect")}
                  </Button>
                </div>
              }
            />
          </>
        ) : null}
      </SettingsGroupCard>

      <AlertDialog open={confirmConnect} onOpenChange={setConfirmConnect}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings.browser.chrome.confirmTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings.browser.chrome.confirmDescription", { port: port ?? "" })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              data-testid="settings-user-chrome-confirm-connect"
              onClick={() => {
                setConfirmConnect(false);
                if (port !== null) void chrome.connect(port);
              }}
            >
              {t("settings.browser.chrome.confirmAction")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
