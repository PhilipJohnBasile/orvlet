// Electron glue for the app lock's second factor (specs/app-lock-totp.md, row 3238): the small prompt window
// shown after the owner authenticated, the Settings operations, and `requireSecondFactor` for the lock.
// The prompt is a Main-owned window with no preload and no network: it reports the typed code through its title
// to Main, so a typed code never reaches a renderer, a log or another process.
import { join, dirname } from "node:path";
import { app, BrowserWindow, ipcMain, safeStorage } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { createDesktopCredentialEncryption } from "./desktopCredentialEncryption.js";
import { resolveDesktopSettingsFilePath } from "./desktopSettingsPath.js";
import { APP_LOCK_TOTP_FILE_NAME, createAppLockTotp, type AppLockTotp, type AppLockVerifyResult } from "./desktopAppLockTotp.js";

const SCHEME = "orvlet-second-factor:";
const MAX_CODE_CHARS = 32;

export type SecondFactorPromptOutcome = { ok: true; method: "totp" | "backup" } | { ok: false; cancelled: true };

function promptHtml(title: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>${title}</title><style>
body{font:14px -apple-system,system-ui,sans-serif;margin:0;padding:20px;background:#1e1e20;color:#f2f2f2}
h1{font-size:15px;margin:0 0 8px}p{margin:0 0 12px;color:#b8b8bd;line-height:1.4}
input{width:100%;box-sizing:border-box;padding:8px 10px;font:16px ui-monospace,monospace;border-radius:6px;border:1px solid #55555c;background:#2a2a2d;color:#fff}
.row{display:flex;gap:8px;margin-top:12px}button,a.btn{padding:7px 14px;border-radius:6px;border:1px solid #55555c;background:#3b3b40;color:#fff;font:14px inherit;text-decoration:none;cursor:default}
button.primary{background:#2f6fed;border-color:#2f6fed}#error{color:#ff8a80;min-height:18px;margin-top:10px}
</style></head><body><form id="form" onsubmit="return false">
<h1>Enter your second factor</h1>
<p>Type the 6-digit code from your authenticator app, or one of your single-use backup codes.</p>
<input id="code" name="code" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" maxlength="${MAX_CODE_CHARS}" autofocus>
<div id="error" role="alert"></div>
<div class="row"><button id="submit" class="primary" type="submit">Continue</button><a id="cancel" class="btn" href="#">Cancel</a></div>
</form><script>
// Main reads the answer from the window title (no navigation, no network); a counter makes every answer a change.
let n = 0;
const send = (kind, value) => { n += 1; document.title = "${SCHEME}" + n + ":" + kind + ":" + value; };
// Every submission clears the previous answer first, so a repeated wrong code is a visible new answer, not an unchanged message.
const errorBox = document.getElementById("error");
document.getElementById("form").addEventListener("submit", (event) => {
  event.preventDefault();
  errorBox.textContent = "Checking\u2026"; errorBox.dataset.state = "checking";
  send("submit", document.getElementById("code").value);
});
document.getElementById("cancel").addEventListener("click", (event) => { event.preventDefault(); send("cancel", ""); });
</script></body></html>`;
}

export function promptForSecondFactor(options: {
  verify(code: string): Promise<AppLockVerifyResult>;
  title: string;
  parent?: BrowserWindow | null;
}): Promise<SecondFactorPromptOutcome> {
  return new Promise((resolve) => {
    const window = new BrowserWindow({
      width: 400,
      height: 280,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      show: false,
      title: options.title,
      ...(options.parent && !options.parent.isDestroyed() ? { parent: options.parent, modal: true } : {}),
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, devTools: false },
    });
    let settled = false;
    let answers = 0;
    const finish = (outcome: SecondFactorPromptOutcome) => {
      if (settled) return;
      settled = true;
      if (!window.isDestroyed()) window.destroy();
      resolve(outcome);
    };
    window.on("closed", () => finish({ ok: false, cancelled: true }));
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    window.webContents.on("page-title-updated", (event, title) => {
      if (!title.startsWith(SCHEME)) return;
      event.preventDefault();
      const [, kind, ...rest] = title.slice(SCHEME.length).split(":");
      if (kind === "cancel") {
        finish({ ok: false, cancelled: true });
        return;
      }
      if (kind !== "submit") return;
      const code = rest.join(":").slice(0, MAX_CODE_CHARS);
      void options.verify(code).then(
        (result) => {
          if (result.ok) {
            finish({ ok: true, method: result.method });
            return;
          }
          answers += 1;
          const message = JSON.stringify(result.message);
          void window.webContents
            .executeJavaScript(
              `{const e=document.getElementById("error");e.textContent=${message};e.dataset.state="answered";e.dataset.answers="${answers}";const c=document.getElementById("code");c.value="";c.focus();}`,
            )
            .catch(() => undefined);
        },
        () => {
          answers += 1;
          void window.webContents
            .executeJavaScript(`{const e=document.getElementById("error");e.textContent="The second factor could not be checked.";e.dataset.state="answered";e.dataset.answers="${answers}";}`)
            .catch(() => undefined);
        },
      );
    });
    void window
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(promptHtml(options.title))}`)
      .then(() => {
        if (settled || window.isDestroyed()) return;
        window.show();
        window.focus();
      })
      .catch(() => finish({ ok: false, cancelled: true }));
  });
}

export interface AppLockTotpInstallation {
  service: AppLockTotp;
  /** Resolves when the user passed the second factor, or immediately when none is set up; rejects on cancel. */
  requireSecondFactor(): Promise<void>;
}

export function installAppLockTotp(options: { logger: { info(message: string): void; warn(message: string, ...rest: unknown[]): void } }): AppLockTotpInstallation {
  const encryption = createDesktopCredentialEncryption({ whenReady: () => app.whenReady(), safeStorage });
  const service = createAppLockTotp({
    filePath: join(dirname(resolveDesktopSettingsFilePath()), APP_LOCK_TOTP_FILE_NAME),
    encryption,
    now: Date.now,
  });
  const focused = () => BrowserWindow.getFocusedWindow();
  const requireSecondFactor = async () => {
    const status = await service.status();
    if (!status.enrolled) return;
    const outcome = await promptForSecondFactor({ verify: (code) => service.verify(code), title: "Unlock Orvlet" });
    if (!outcome.ok) {
      options.logger.info("[app-lock] second factor: cancelled");
      throw new Error("The second factor was not completed.");
    }
    options.logger.info(`[app-lock] second factor: success (${outcome.method})`);
  };
  const guard = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      options.logger.warn("[app-lock] second factor operation failed", error instanceof Error ? error.message : String(error));
      throw new Error(error instanceof Error && error.message ? error.message : "The second factor could not be changed.");
    }
  };
  const text = (value: unknown, label: string): string => {
    if (typeof value !== "string" || value.length > MAX_CODE_CHARS) throw new Error(`${label} is not valid.`);
    return value;
  };
  ipcMain.handle(PlatformChannels.AppLockTotpStatus, () => guard(() => service.status()));
  ipcMain.handle(PlatformChannels.AppLockTotpBegin, () =>
    guard(async () => service.beginEnrollment()),
  );
  ipcMain.handle(PlatformChannels.AppLockTotpConfirm, (_event, code: unknown) => guard(() => service.confirmEnrollment(text(code, "The code"))));
  ipcMain.handle(PlatformChannels.AppLockTotpDisable, (_event, code: unknown) => guard(() => service.disable(text(code, "The code"))));
  ipcMain.handle(PlatformChannels.AppLockTotpRegenerate, (_event, code: unknown) =>
    guard(() => service.regenerateBackupCodes(text(code, "The code"))),
  );
  // "Check it now": the same prompt as the unlock, with no effect on the lock.
  ipcMain.handle(PlatformChannels.AppLockTotpCheck, () =>
    guard(async () => {
      const status = await service.status();
      if (!status.enrolled) throw new Error("No second factor is set up.");
      const outcome = await promptForSecondFactor({ verify: (code) => service.verify(code), title: "Check your second factor", parent: focused() });
      return outcome.ok ? { ok: true as const, method: outcome.method } : { ok: false as const, cancelled: true as const };
    }),
  );
  return { service, requireSecondFactor };
}
