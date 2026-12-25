// Settings → Privacy & network → App lock → Second factor (specs/app-lock-totp.md, row 3238).
// An optional authenticator-app code (and single-use backup codes) asked after Touch ID or the Mac password.
// Everything is local: no account, no server. The secret is shown only while setting up.
import { useCallback, useEffect, useState } from "react";
import type { AppLockTotpEnrollment, AppLockTotpStatusView } from "@orvlet/shared/platform";
import { QrCodeImage } from "@/components/QrCodeImage.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

type Mode = "idle" | "enrolling" | "backup-codes" | "disabling" | "regenerating";

export function AppLockTotpSettings({ lockEnabled }: { lockEnabled: boolean }) {
  const platform = useOptionalPlatform();
  const [status, setStatus] = useState<AppLockTotpStatusView | null>(null);
  const [mode, setMode] = useState<Mode>("idle");
  const [enrollment, setEnrollment] = useState<AppLockTotpEnrollment | null>(null);
  const [code, setCode] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [codes, setCodes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    if (!platform?.getAppLockTotpStatus) return;
    try {
      setStatus(await platform.getAppLockTotpStatus());
    } catch (error) {
      logger.warn("[app-lock] second factor status failed", { error: String(error) });
    }
  }, [platform]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (!platform?.getAppLockTotpStatus || !platform.beginAppLockTotpEnrollment) return null;

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setProblem(null);
    try {
      await work();
    } catch (error) {
      setProblem(error instanceof Error && error.message ? error.message : "That did not work.");
    } finally {
      setBusy(false);
      await refresh();
    }
  };
  const reset = () => {
    setMode("idle");
    setEnrollment(null);
    setCode("");
    setProblem(null);
  };

  const enrolled = status?.enrolled === true;
  const description = enrolled
    ? `On. ${status?.backupCodesRemaining ?? 0} single-use backup ${status?.backupCodesRemaining === 1 ? "code" : "codes"} left. Asked after Touch ID or your Mac password.`
    : lockEnabled
      ? "Also ask for a 6-digit code from an authenticator app after Touch ID or your Mac password. Nothing leaves this Mac."
      : "Also ask for a 6-digit code from an authenticator app. It is asked only while app lock is on. Nothing leaves this Mac.";

  return (
    <>
      <SettingsRow
        label="Second factor (authenticator app)"
        description={description}
        control={
          enrolled ? (
            <div className="flex gap-2">
              <Button variant="outline" disabled={busy} data-testid="settings-app-lock-totp-check" onClick={() => void run(async () => { const r = await platform.checkAppLockTotp?.(); if (r?.ok) toast("The second factor works."); })}>Check it now</Button>
              <Button variant="outline" disabled={busy} data-testid="settings-app-lock-totp-regenerate" onClick={() => { reset(); setMode("regenerating"); }}>New backup codes</Button>
              <Button variant="outline" disabled={busy} data-testid="settings-app-lock-totp-disable" onClick={() => { reset(); setMode("disabling"); }}>Turn off</Button>
            </div>
          ) : (
            <Button variant="outline" disabled={busy} data-testid="settings-app-lock-totp-setup" onClick={() => void run(async () => { reset(); setEnrollment(await platform.beginAppLockTotpEnrollment!()); setMode("enrolling"); })}>Set up</Button>
          )
        }
      />
      {mode === "enrolling" && enrollment ? (
        <div className="flex flex-col gap-3 px-4 py-3" data-testid="settings-app-lock-totp-enroll">
          <p className="text-ui-base text-foreground-subtle">Scan this code with an authenticator app, or type the key into it. Then enter the 6-digit code it shows.</p>
          <QrCodeImage text={enrollment.uri} label="Authenticator setup code" testId="settings-app-lock-totp-qr" />
          <p className="font-mono text-ui-base break-all" data-testid="settings-app-lock-totp-secret">{enrollment.groupedSecret}</p>
          <div className="flex gap-2">
            <Input value={code} inputMode="numeric" autoComplete="one-time-code" aria-label="Authenticator code" data-testid="settings-app-lock-totp-code" onChange={(event) => setCode(event.currentTarget.value)} />
            <Button disabled={busy || code.trim().length < 6} data-testid="settings-app-lock-totp-confirm" onClick={() => void run(async () => {
              const result = await platform.confirmAppLockTotpEnrollment!(code);
              if (!result.ok) { setProblem(result.message); return; }
              setCodes(result.backupCodes); setEnrollment(null); setCode(""); setMode("backup-codes");
            })}>Confirm</Button>
            <Button variant="outline" disabled={busy} onClick={reset}>Cancel</Button>
          </div>
        </div>
      ) : null}
      {mode === "backup-codes" ? (
        <div className="flex flex-col gap-3 px-4 py-3" data-testid="settings-app-lock-totp-backup">
          <p className="text-ui-base text-foreground-subtle">Save these single-use backup codes somewhere safe. Each works once if you lose your authenticator. They are not shown again.</p>
          <pre className="font-mono text-ui-base" data-testid="settings-app-lock-totp-backup-codes">{codes.join("\n")}</pre>
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => void platform.writeClipboardText?.(codes.join("\n")).then(() => toast("Backup codes copied."), () => toast("Could not copy the codes.", { variant: "warning" }))}>Copy</Button>
            <Button data-testid="settings-app-lock-totp-backup-done" onClick={() => { setCodes([]); reset(); }}>I saved them</Button>
          </div>
        </div>
      ) : null}
      {mode === "disabling" || mode === "regenerating" ? (
        <div className="flex flex-col gap-3 px-4 py-3" data-testid="settings-app-lock-totp-confirm-code">
          <p className="text-ui-base text-foreground-subtle">{mode === "disabling" ? "Enter a current code or an unused backup code to turn the second factor off." : "Enter a current code or an unused backup code to replace your backup codes."}</p>
          <div className="flex gap-2">
            <Input value={code} autoComplete="one-time-code" aria-label="Code" data-testid="settings-app-lock-totp-proof" onChange={(event) => setCode(event.currentTarget.value)} />
            <Button disabled={busy || code.trim().length < 6} data-testid="settings-app-lock-totp-proof-submit" onClick={() => void run(async () => {
              if (mode === "disabling") {
                const result = await platform.disableAppLockTotp!(code);
                if (!result.ok) { setProblem(result.message); return; }
                reset();
              } else {
                const result = await platform.regenerateAppLockTotpBackupCodes!(code);
                if (!result.ok) { setProblem(result.message); return; }
                setCodes(result.backupCodes); setCode(""); setMode("backup-codes");
              }
            })}>Continue</Button>
            <Button variant="outline" disabled={busy} onClick={reset}>Cancel</Button>
          </div>
        </div>
      ) : null}
      {problem ? <p role="alert" className="px-4 pb-3 text-ui-base text-foreground-subtle" data-testid="settings-app-lock-totp-problem">{problem}</p> : null}
    </>
  );
}
