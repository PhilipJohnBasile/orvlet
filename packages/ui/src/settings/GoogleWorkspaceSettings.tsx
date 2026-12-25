// Settings -> Connectors -> Google Docs and Slides (specs/google-docs-slides-export.md): the user's
// own Google OAuth client, the sign-in with its consent, and the connected account. The Local Host
// owns the secret, the tokens and every request; this page holds drafts and the last status only.
import { useCallback, useEffect, useRef, useState } from "react";
import type { GoogleWorkspaceConsent, GoogleWorkspaceState } from "@orvlet/shared";
import type { IGoogleWorkspaceService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { StatusDot } from "@/settings/StatusDot.js";

const POLL_MS = 1_000;

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, "");
}

export function GoogleWorkspaceSettings({ isRemoteWorkspace }: { isRemoteWorkspace: boolean }) {
  const service: IGoogleWorkspaceService | null = useOptionalServices()?.googleWorkspaceService ?? null;
  const platform = useOptionalPlatform();
  const [state, setState] = useState<GoogleWorkspaceState | null>(null);
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [consent, setConsent] = useState<GoogleWorkspaceConsent | null>(null);
  const [busy, setBusy] = useState(false);
  const clientIdTouched = useRef(false);
  // Google Picker (specs/google-workspace-in-place-edit.md): the user's own project number and browser API key.
  const [pickerAppId, setPickerAppId] = useState("");
  const [pickerKey, setPickerKey] = useState("");
  const pickerAppIdTouched = useRef(false);

  const refresh = useCallback(async () => {
    if (!service) return;
    try {
      const next = await service.getState();
      setState(next);
      if (!clientIdTouched.current) setClientId(next.clientId ?? "");
      if (!pickerAppIdTouched.current) setPickerAppId(next.pickerAppId ?? "");
    } catch (error) {
      logger.warn("[google-workspace] status failed", error);
    }
  }, [service]);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  // Follows a sign-in in the browser; nothing polls otherwise.
  useEffect(() => {
    if (!state?.signInPending) return undefined;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [refresh, state?.signInPending]);

  if (!service) return null;

  const run = async (operation: () => Promise<unknown>, success: string | null, failure: string) => {
    setBusy(true);
    try {
      await operation();
      if (success) toast(success);
    } catch (error) {
      // Never log the secret; the message comes from validation or the Host.
      toast(`${failure}: ${errorText(error)}`, { variant: "warning" });
    } finally {
      setBusy(false);
      await refresh();
    }
  };

  const saveClient = () =>
    run(
      async () => {
        const next = await service.saveClient({ clientId: clientId.trim(), ...(secret.trim() ? { clientSecret: secret.trim() } : {}) });
        setState(next);
        setSecret("");
        clientIdTouched.current = false;
      },
      "Google client saved.",
      "Could not save the Google client",
    );

  const savePicker = () =>
    run(
      async () => {
        const next = await service.savePicker({ appId: pickerAppId.trim(), ...(pickerKey.trim() ? { developerKey: pickerKey.trim() } : {}) });
        setState(next);
        setPickerKey("");
        pickerAppIdTouched.current = false;
      },
      "Google file picker saved.",
      "Could not save the file picker settings",
    );

  const showConsent = () =>
    run(
      async () => {
        setConsent(await service.describeSignIn());
      },
      null,
      "Could not prepare the sign-in",
    );

  const continueInBrowser = () =>
    run(
      async () => {
        if (!consent) return;
        const start = await service.beginSignIn({ confirmClientId: consent.clientId });
        setConsent(null);
        if (!start.followed) await platform?.openExternal(start.authUrl);
      },
      null,
      "Could not start the sign-in",
    );

  const connected = state?.signedIn === true;
  const tone = connected ? "green" : state?.signInNeeded ? "amber" : "muted";
  const statusText = !state
    ? "Checking…"
    : connected
      ? `Connected as ${state.identity}`
      : state.signInPending
        ? "Waiting for the sign-in in your browser…"
        : state.signInNeeded
          ? "Sign in again"
          : "Not connected";

  return (
    <SettingsSubsection
      title="Google Docs and Slides"
      description="Lets the agent create a native, editable Google Docs document or Google Slides deck in your own Google account. You bring your own Google Cloud OAuth client (type Desktop app); Orvlet has no Google app of its own. The only permission requested lets Orvlet see and edit the files it creates. Every export asks you first and shows the account and content. Refused while Work offline is on."
    >
      <div data-testid="settings-google-workspace">
        {isRemoteWorkspace ? (
          <p className="px-4 py-3 text-ui-base text-foreground-subtle">Export works with local workspaces only; the current workspace is remote.</p>
        ) : null}
        <SettingsRow
          label="OAuth client ID"
          description="Ends in .apps.googleusercontent.com."
          controlLayout="wide"
          control={
            <Input
              value={clientId}
              placeholder="….apps.googleusercontent.com"
              aria-label="Google OAuth client ID"
              data-testid="settings-google-client-id"
              className="font-mono"
              onChange={(event) => {
                clientIdTouched.current = true;
                setClientId(event.currentTarget.value);
              }}
            />
          }
        />
        <SettingsRow
          label="OAuth client secret"
          description={state?.hasClientSecret ? "Saved in the credential store. Enter a new secret to replace it." : "Kept in the credential store on this Mac and never shown again."}
          controlLayout="wide"
          control={
            <div className="flex gap-2">
              <Input
                type="password"
                autoComplete="off"
                value={secret}
                placeholder={state?.hasClientSecret ? "Saved" : "Client secret"}
                aria-label="Google OAuth client secret"
                data-testid="settings-google-client-secret"
                onChange={(event) => setSecret(event.currentTarget.value)}
              />
              <Button
                type="button"
                disabled={busy || !clientId.trim() || (!secret.trim() && !state?.hasClientSecret)}
                data-testid="settings-google-save"
                onClick={() => void saveClient()}
              >
                Save
              </Button>
            </div>
          }
        />
        <SettingsRow
          label={
            <span className="flex items-center gap-2">
              <StatusDot tone={tone} spinning={state?.signInPending === true} />
              <span data-testid="settings-google-status">{statusText}</span>
            </span>
          }
          description={state?.lastError}
          control={
            <div className="flex gap-2">
              {state?.signInPending ? (
                <Button type="button" variant="outline" disabled={busy} data-testid="settings-google-cancel-sign-in" onClick={() => void run(() => service.cancelSignIn(), null, "Could not cancel")}>
                  Cancel sign-in
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy || isRemoteWorkspace || !state?.clientId || !state?.hasClientSecret}
                  data-testid="settings-google-sign-in"
                  onClick={() => void showConsent()}
                >
                  {connected ? "Sign in again…" : "Sign in…"}
                </Button>
              )}
              {connected ? (
                <Button type="button" variant="outline" disabled={busy} data-testid="settings-google-sign-out" onClick={() => void run(() => service.signOut(), "Signed out of Google.", "Could not sign out")}>
                  Sign out
                </Button>
              ) : null}
            </div>
          }
        />
        <SettingsRow
          label="File picker (edit existing files)"
          description={
            state?.hasPickerKey
              ? "Saved. Lets you pick an existing Google Docs, Sheets or Slides file so the agent may edit it in place; Orvlet can then open only the files you pick. Enter a new key to replace it."
              : "To let the agent edit an existing file, enter the project number and a browser API key of the same Google Cloud project as your OAuth client (with the Google Picker API enabled). The key is kept in the credential store on this Mac."
          }
          controlLayout="wide"
          control={
            <div className="flex gap-2">
              <Input
                value={pickerAppId}
                inputMode="numeric"
                placeholder="Project number"
                aria-label="Google Cloud project number"
                data-testid="settings-google-picker-app-id"
                className="font-mono"
                onChange={(event) => {
                  pickerAppIdTouched.current = true;
                  setPickerAppId(event.currentTarget.value);
                }}
              />
              <Input
                type="password"
                autoComplete="off"
                value={pickerKey}
                placeholder={state?.hasPickerKey ? "Saved" : "Browser API key"}
                aria-label="Google browser API key"
                data-testid="settings-google-picker-key"
                onChange={(event) => setPickerKey(event.currentTarget.value)}
              />
              <Button
                type="button"
                disabled={busy || !pickerAppId.trim() || (!pickerKey.trim() && !state?.hasPickerKey)}
                data-testid="settings-google-picker-save"
                onClick={() => void savePicker()}
              >
                Save
              </Button>
            </div>
          }
        />
        {consent ? (
          <div className="border-t border-border px-4 py-3 text-ui-base" data-testid="settings-google-consent" role="group" aria-label="Google sign-in consent">
            <p className="font-medium text-foreground">Before you continue</p>
            <p className="mt-1 text-foreground-subtle">Nothing has been sent to Google yet. Continuing opens your browser at Google's sign-in page.</p>
            <dl className="mt-2 space-y-1">
              <div>
                <dt className="inline text-foreground-subtle">OAuth client: </dt>
                <dd className="inline break-all font-mono" data-testid="settings-google-consent-client">{consent.clientId}</dd>
              </div>
              <div>
                <dt className="inline text-foreground-subtle">Sign-in page: </dt>
                <dd className="inline break-all font-mono" data-testid="settings-google-consent-endpoint">{consent.authorizationEndpoint}</dd>
              </div>
              <div>
                <dt className="inline text-foreground-subtle">Permission: </dt>
                <dd className="inline" data-testid="settings-google-consent-scope">
                  {consent.scopes.map((entry) => `${entry.description} (${entry.scope})`).join(" ")}
                </dd>
              </div>
              <div>
                <dt className="inline text-foreground-subtle">Answer returns to: </dt>
                <dd className="inline">{consent.redirectDescription}</dd>
              </div>
            </dl>
            <div className="mt-3 flex gap-2">
              <Button type="button" disabled={busy} data-testid="settings-google-consent-continue" onClick={() => void continueInBrowser()}>
                Continue in browser
              </Button>
              <Button type="button" variant="outline" data-testid="settings-google-consent-cancel" onClick={() => setConsent(null)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </SettingsSubsection>
  );
}
