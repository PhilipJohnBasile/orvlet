// Isolated native smoke fixture. Run through scripts/verify-preview-color-scheme.mjs.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app, BrowserWindow, nativeTheme, type WebContents } from "electron";
import { BrowserGuestManager } from "../../packages/desktop/src/main/browserView/browserGuestManager.js";

async function main() {
  const profile = await mkdtemp(join(tmpdir(), "orvlet-color-scheme-smoke-"));
  app.setPath("userData", profile);
  await app.whenReady();
  const win = new BrowserWindow({
    show: false,
    width: 1000,
    height: 700,
    webPreferences: {
      webviewTag: true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  const manager = new BrowserGuestManager();
  const receipts: Array<{ label: string; dark: boolean; background: string; color: string }> = [];
  try {
    await win.loadURL("data:text/html,<html><body></body></html>");
    const page =
      "data:text/html," +
      encodeURIComponent(
        "<!doctype html><style>body{background:rgb(255,255,255);color:rgb(0,0,0)}@media(prefers-color-scheme:dark){body{background:rgb(0,0,0);color:rgb(255,255,255)}}</style><h1>Preview colors</h1>",
      );
    const attach = async (id: string): Promise<WebContents> => {
      const ready = new Promise<WebContents>((resolve) =>
        win.webContents.once("did-attach-webview", (_event, guest) =>
          guest.once("did-finish-load", () => resolve(guest)),
        ),
      );
      await win.webContents.executeJavaScript(
        `(() => {const view=document.createElement('webview');view.id=${JSON.stringify(id)};view.src=${JSON.stringify(page)};view.style='width:400px;height:500px';document.body.append(view);})()`,
      );
      const guest = await ready;
      assert.equal(
        manager.attachGuest(id, guest.id, {
          windowId: win.id,
          workspaceKey: "/smoke/color-scheme",
          sessionId: "smoke",
        }).ok,
        true,
      );
      return guest;
    };
    const observe = async (label: string, guest: WebContents, dark: boolean) => {
      const actual = await guest.executeJavaScript(
        `({dark:matchMedia('(prefers-color-scheme:dark)').matches,background:getComputedStyle(document.body).backgroundColor,color:getComputedStyle(document.body).color})`,
      );
      assert.equal(actual.dark, dark, label);
      assert.equal(actual.background, dark ? "rgb(0, 0, 0)" : "rgb(255, 255, 255)", label);
      receipts.push({ label, ...actual });
    };
    const first = await attach("browser:preview");
    const other = await attach("browser:other");
    const systemDark = nativeTheme.shouldUseDarkColors;
    await manager.setColorSchemeFromRenderer("browser:preview", "dark", win.id);
    await observe("dark selected", first, true);
    await observe("other tab unchanged", other, systemDark);
    const reload = new Promise<void>((resolve) => first.once("did-finish-load", resolve));
    first.reload();
    await reload;
    await observe("dark survives reload", first, true);
    await manager.setColorSchemeFromRenderer("browser:preview", "light", win.id);
    await observe("light selected", first, false);
    await observe("other tab follows system while preview is light", other, systemDark);
    await manager.setColorSchemeFromRenderer("browser:preview", null, win.id);
    await observe("system restored", first, systemDark);
    await assert.rejects(
      manager.setColorSchemeFromRenderer("browser:preview", "dark", win.id + 1),
      /unavailable/,
    );
    await observe("other window rejected", first, systemDark);
    const receipt = {
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      systemDark,
      receipts,
    };
    await writeFile(join(profile, "receipt.json"), JSON.stringify(receipt, null, 2));
    console.log(JSON.stringify({ profile, ...receipt }, null, 2));
  } finally {
    manager.disposeAll();
    win.destroy();
  }
}
main().then(
  () => app.exit(0),
  (error) => {
    console.error(error);
    app.exit(1);
  },
);
setTimeout(() => {
  console.error("Smoke timeout");
  app.exit(2);
}, 20000).unref();
