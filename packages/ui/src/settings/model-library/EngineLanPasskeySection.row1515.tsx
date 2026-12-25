// Passkey gating for LAN sharing (specs/passkey-shared-access-row1515.md, wave 4): enrollment,
// sign-in, revocation and recovery over the settings operations. A minted session token is handed
// to the parent card and kept only in memory there.
import { useState } from "react";
import type {
  OrvletEngineLanPasskey,
  OrvletEngineLanPasskeyAuthenticationOptions,
  OrvletEngineLanPasskeyRegistrationOptions,
} from "@orvlet/shared/orvlet-engine-lan";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SwitchRow } from "@/settings/SettingsFormRows.js";
import { describe } from "@/settings/local-models/localModelsShared.js";

/** base64url text → bytes (the Main passkey options carry base64url strings). Pure. */
export function passkeyBytesFromBase64Url(text: string): Uint8Array {
  const padded = text.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
  const binary = atob(padded);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/** Bytes → base64url text for the Main passkey finish calls. Pure. */
export function passkeyBase64UrlFromBytes(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** The WebAuthn creation options for Main's registration options. Pure. */
export function passkeyCreationOptions(options: OrvletEngineLanPasskeyRegistrationOptions): PublicKeyCredentialCreationOptions {
  return {
    challenge: passkeyBytesFromBase64Url(options.challenge).buffer as ArrayBuffer,
    rp: options.rp,
    user: {
      id: passkeyBytesFromBase64Url(options.user.id).buffer as ArrayBuffer,
      name: options.user.name,
      displayName: options.user.displayName,
    },
    pubKeyCredParams: options.pubKeyCredParams,
    timeout: options.timeout,
    attestation: options.attestation,
    excludeCredentials: options.excludeCredentials.map((credential) => ({
      type: "public-key" as const,
      id: passkeyBytesFromBase64Url(credential.id).buffer as ArrayBuffer,
    })),
  };
}

/** The WebAuthn request options for Main's authentication options. Pure. */
export function passkeyRequestOptions(options: OrvletEngineLanPasskeyAuthenticationOptions): PublicKeyCredentialRequestOptions {
  return {
    challenge: passkeyBytesFromBase64Url(options.challenge).buffer as ArrayBuffer,
    rpId: options.rpId,
    timeout: options.timeout,
    allowCredentials: options.allowCredentials.map((credential) => ({
      type: "public-key" as const,
      id: passkeyBytesFromBase64Url(credential.id).buffer as ArrayBuffer,
    })),
  };
}

export function EngineLanPasskeySection({
  passkey,
  onSession,
  onChanged,
}: {
  passkey: OrvletEngineLanPasskey;
  onSession(token: string): void;
  onChanged(): void;
}) {
  const { providerSettingsService } = useServices();
  const [busy, setBusy] = useState(false);
  const [label, setLabel] = useState("");
  const [recoveryCode, setRecoveryCode] = useState("");
  const [generatedCode, setGeneratedCode] = useState<string | null>(null);
  const webAuthnAvailable = typeof navigator !== "undefined" && typeof navigator.credentials?.create === "function";

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
      onChanged();
    } catch (error) {
      logger.warn("[ModelLibrary] Passkey action failed", error);
      toast(describe(error), { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const enroll = () =>
    void run(async () => {
      const options = await providerSettingsService.beginOrvletEngineLanPasskeyRegistration(label.trim() || "Passkey");
      const credential = (await navigator.credentials.create({ publicKey: passkeyCreationOptions(options) })) as PublicKeyCredential | null;
      if (!credential) throw new Error("No passkey was created.");
      const response = credential.response as AuthenticatorAttestationResponse;
      await providerSettingsService.finishOrvletEngineLanPasskeyRegistration({
        credentialId: passkeyBase64UrlFromBytes(credential.rawId),
        clientDataJSON: passkeyBase64UrlFromBytes(response.clientDataJSON),
        attestationObject: passkeyBase64UrlFromBytes(response.attestationObject),
      });
      setLabel("");
      toast("Passkey enrolled.");
    });

  const signIn = () =>
    void run(async () => {
      const options = await providerSettingsService.beginOrvletEngineLanPasskeyAuthentication();
      const credential = (await navigator.credentials.get({ publicKey: passkeyRequestOptions(options) })) as PublicKeyCredential | null;
      if (!credential) throw new Error("No passkey assertion was returned.");
      const response = credential.response as AuthenticatorAssertionResponse;
      const minted = await providerSettingsService.finishOrvletEngineLanPasskeyAuthentication({
        credentialId: passkeyBase64UrlFromBytes(credential.rawId),
        clientDataJSON: passkeyBase64UrlFromBytes(response.clientDataJSON),
        authenticatorData: passkeyBase64UrlFromBytes(response.authenticatorData),
        signature: passkeyBase64UrlFromBytes(response.signature),
      });
      onSession(minted.sessionToken);
      toast("Signed in with a passkey for this sharing session.");
    });

  const redeem = () =>
    void run(async () => {
      const minted = await providerSettingsService.redeemOrvletEngineLanPasskeyRecoveryCode(recoveryCode.trim());
      onSession(minted.sessionToken);
      setRecoveryCode("");
      toast("Signed in with the recovery code.");
    });

  return (
    <div data-testid="engine-lan-passkey">
      <SwitchRow
        label="Require a passkey"
        description="While on, starting sharing and copying the LAN key need a passkey session from this Mac's profile. Devices still use the LAN key."
        checked={passkey.enabled}
        disabled={busy}
        testId="engine-lan-passkey-enabled"
        onChange={(checked) => void run(async () => { await providerSettingsService.setOrvletEngineLanPasskeyEnabled(checked); })}
      />
      <div className="space-y-2 border-t border-border px-4 py-3">
        {passkey.credentials.length === 0 ? (
          <p className="text-ui-sm text-foreground-subtle">No passkey is enrolled yet.</p>
        ) : (
          <ul className="space-y-1 text-ui-sm text-foreground" data-testid="engine-lan-passkey-credentials">
            {passkey.credentials.map((credential) => (
              <li key={credential.id} className="flex flex-wrap items-center gap-2">
                <span>
                  {credential.label}
                  {credential.revokedAt !== null ? " · revoked" : ""}
                </span>
                {credential.revokedAt === null ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    data-testid="engine-lan-passkey-revoke-credential"
                    onClick={() => void run(async () => { await providerSettingsService.revokeOrvletEngineLanPasskeyCredential(credential.id); })}
                  >
                    Revoke
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {passkey.sessions.length > 0 ? (
          <ul className="space-y-1 text-ui-sm text-foreground-subtle" data-testid="engine-lan-passkey-sessions">
            {passkey.sessions.map((session) => (
              <li key={session.id} className="flex flex-wrap items-center gap-2">
                <span>
                  Session until {new Date(session.expiresAt).toLocaleString()}
                  {session.viaRecoveryCode ? " · recovery code" : ""}
                  {session.revokedAt !== null ? " · revoked" : ""}
                </span>
                {session.revokedAt === null ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    data-testid="engine-lan-passkey-revoke-session"
                    onClick={() => void run(async () => { await providerSettingsService.revokeOrvletEngineLanPasskeySession(session.id); })}
                  >
                    Revoke session
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      {webAuthnAvailable ? (
        <>
          <SettingsRow
            label="Enroll a passkey"
            control={
              <div className="flex flex-wrap justify-end gap-2">
                <Input aria-label="Passkey name" placeholder="Name" value={label} disabled={busy} data-testid="engine-lan-passkey-label" onChange={(event) => setLabel(event.target.value)} />
                <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="engine-lan-passkey-enroll" onClick={enroll}>
                  Enroll passkey
                </Button>
                <Button type="button" size="sm" variant="outline" disabled={busy || passkey.credentials.every((c) => c.revokedAt !== null)} data-testid="engine-lan-passkey-sign-in" onClick={signIn}>
                  Sign in with passkey
                </Button>
              </div>
            }
            controlLayout="wide"
          />
        </>
      ) : (
        <p className="border-t border-border px-4 py-3 text-ui-sm text-foreground-subtle">
          Passkey enrollment and sign-in need WebAuthn, which this window does not offer. Recovery codes still work below.
        </p>
      )}
      <SettingsRow
        label="Recovery code"
        description="A one-time local code, shown once. Redeeming it signs in once and is recorded in the passkey history."
        control={
          <div className="flex flex-wrap justify-end gap-2">
            <Input aria-label="Recovery code" value={recoveryCode} disabled={busy} data-testid="engine-lan-passkey-recovery-input" onChange={(event) => setRecoveryCode(event.target.value)} />
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              data-testid="engine-lan-passkey-recovery-generate"
              onClick={() => void run(async () => { setGeneratedCode(await providerSettingsService.generateOrvletEngineLanPasskeyRecoveryCode()); })}
            >
              Generate code
            </Button>
            <Button type="button" size="sm" variant="outline" disabled={busy || !recoveryCode.trim()} data-testid="engine-lan-passkey-recovery-redeem" onClick={redeem}>
              Use code
            </Button>
          </div>
        }
        controlLayout="wide"
      />
      {generatedCode ? (
        <p className="border-t border-border px-4 py-3 font-mono text-ui-sm text-foreground" role="status" data-testid="engine-lan-passkey-recovery-generated">
          {generatedCode} — write it down now; it is shown only once.
        </p>
      ) : null}
    </div>
  );
}
