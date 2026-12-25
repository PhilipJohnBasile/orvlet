// Settings → Browser → "Saved passwords" (specs/browser-credential-fill-v153-row1376.md, "Saved
// passwords"): where saved passwords come from and the sites the user allowed Orvlet to use them on.
// Only origins and account names are shown; a password never reaches this page.
import { useCallback, useEffect, useState } from "react";
import type { BrowserPasswordsState } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";

export function BrowserSavedPasswordsSettingsGroup() {
  const passwords = useOptionalPlatform()?.browserPasswords;
  const [state, setState] = useState<BrowserPasswordsState | null>(null);

  const refresh = useCallback(() => {
    if (!passwords) return;
    void passwords.state().then(setState, (error: unknown) => logger.warn("[browser-passwords] state failed", error));
  }, [passwords]);
  useEffect(() => refresh(), [refresh]);

  if (!passwords) return null;
  const revoke = (request: { origin?: string; account?: string }) =>
    void passwords.revoke(request).then(setState, (error: unknown) => logger.warn("[browser-passwords] revoke failed", error));
  const grants = state?.grants ?? [];
  return (
    <section className="space-y-3" data-testid="settings-browser-passwords">
      <h3 className="text-ui-lg font-semibold text-foreground">Saved passwords</h3>
      <SettingsGroupCard>
        {(state?.managers ?? []).map((manager) => (
          <SwitchRow
            key={manager.id}
            label={`Sign in with ${manager.label}`}
            description={
              manager.available
                ? `Offer ${manager.label} logins for the exact site in the sign-in prompt. ${manager.label} asks you to approve each use in its own app; Orvlet never sees your master password, never shows a password to the agent, and keeps nothing.`
                : `${manager.label}'s command-line tool (op) was not found on this Mac. Install it and turn on its app integration to use this.`
            }
            checked={manager.enabled}
            disabled={!manager.available && !manager.enabled}
            testId={`settings-browser-password-manager-${manager.id}`}
            onChange={(enabled) => void passwords.setManager({ id: manager.id, enabled }).then(setState, (error: unknown) => logger.warn("[browser-passwords] manager change failed", error))}
          />
        ))}
        <SettingsRow
          label="Sites allowed to use a saved password"
          description={
            state?.source
              ? `When the agent asks to sign in, you can fill a password saved in ${state.source.label}. Orvlet reads it only after you allow that account on that exact site, checks the grant again every time, and never shows the password to the agent. Passwords the Passwords app keeps in iCloud Keychain cannot be read by other apps; paste those instead.`
              : "No saved-password source is available on this Mac, so sign-ins use the masked paste prompt."
          }
          control={
            <Button type="button" size="sm" variant="outline" disabled={grants.length === 0} onClick={() => revoke({})} data-testid="settings-browser-passwords-revoke-all">
              Revoke all
            </Button>
          }
          detail={
            <div className="space-y-1">
              {state && grants.length === 0 ? <p className="text-ui-sm text-foreground-subtle">No sites are allowed yet.</p> : null}
              <ul className="space-y-1" data-testid="settings-browser-passwords-list">
                {grants.map((grant) => (
                  <li key={`${grant.origin} ${grant.account}`} className="flex items-center justify-between gap-3 text-ui-sm" data-testid="settings-browser-passwords-grant" data-origin={grant.origin} data-account={grant.account}>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-foreground">{grant.origin}</span>
                      <span className="block truncate text-foreground-subtle">
                        {grant.account}
                        {grant.lastUsedAt ? ` · last used ${new Date(grant.lastUsedAt).toLocaleString()}` : " · not used yet"}
                      </span>
                    </span>
                    <Button type="button" size="sm" variant="ghost" onClick={() => revoke({ origin: grant.origin, account: grant.account })} data-testid="settings-browser-passwords-revoke">
                      Revoke
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          }
        />
      </SettingsGroupCard>
    </section>
  );
}
