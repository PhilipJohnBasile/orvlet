// Run with: pnpm exec tsx --test tests/finder-open-folder.test.ts
// Open folder from Finder (Services ▸ "Open in Orvlet"): the installer writes the Automator service
// into a temporary HOME's ~/Library/Services (valid property lists, rewritten only when changed); the
// service's own shell script, run with the selected items, picks the first folder and hands Orvlet an
// encoded `orvlet://workspace/open` link; Main's deep-link handler asks before opening a folder from
// outside, refuses network and missing paths, and routes the folder to the window once its renderer
// is ready. Electron is the boundary: a scripted stand-in (dialog answer, window, webContents), and
// the script's `/usr/bin/open` is replaced by a recorder so nothing is launched.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const exec = promisify(execFile);

interface ElectronStandIn {
  dialogAnswers: number[];
  dialogs: Array<{ message?: string; detail?: string }>;
  sent: Array<{ channel: string; payload: unknown }>;
  shown: number;
}
const electron: ElectronStandIn = { dialogAnswers: [], dialogs: [], sent: [], shown: 0 };
(globalThis as { __electronStandIn?: ElectronStandIn }).__electronStandIn = electron;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") {
      const source = [
        "const s = globalThis.__electronStandIn;",
        "export const app = { show() { s.shown += 1; }, isPackaged: false };",
        "export const dialog = { showMessageBoxSync(windowOrOptions, maybeOptions) { const options = maybeOptions ?? windowOrOptions; s.dialogs.push(options); return s.dialogAnswers.shift() ?? 1; } };",
        "export class BrowserWindow { static getFocusedWindow() { return null; } static getAllWindows() { return []; } }",
        "export default { app, dialog, BrowserWindow };",
      ].join("\n");
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { installFinderOpenFolderWorkflow } = await import("../packages/desktop/src/main/desktopFinderOpenFolderWorkflow.ts");
const { deliverPendingDeepLink, handleDeepLink } = await import("../packages/desktop/src/main/desktopDeepLink.ts");

const logger = { info: () => undefined, warn: () => undefined };

function windowStandIn(webContentsId: number) {
  return {
    isDestroyed: () => false,
    isMinimized: () => false,
    restore: () => undefined,
    isVisible: () => true,
    show: () => undefined,
    focus: () => undefined,
    webContents: {
      id: webContentsId,
      send: (channel: string, payload: unknown) => electron.sent.push({ channel, payload }),
    },
  };
}

test("the Finder service is installed once, runs its script, and the folder opens after confirmation", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-finder-service-")));
  try {
    let refreshes = 0;
    const install = () =>
      installFinderOpenFolderWorkflow({ platform: "darwin", locale: "en-US", homeDir: home, logger, refreshServicesIndex: () => (refreshes += 1) });
    install();
    const bundle = join(home, "Library", "Services", "Open in Orvlet.workflow", "Contents");
    for (const file of ["Info.plist", "document.wflow", "Resources/document.wflow"]) {
      await exec("plutil", ["-lint", join(bundle, file)]);
    }
    const info = await readFile(join(bundle, "Info.plist"), "utf8");
    assert.match(info, /<string>Open in Orvlet<\/string>/u);
    assert.match(info, /<string>com\.apple\.finder<\/string>/u);
    assert.match(info, /public\.folder/u);
    assert.equal(refreshes, 1);
    install();
    assert.equal(refreshes, 1, "an unchanged service is not rewritten");
    installFinderOpenFolderWorkflow({ platform: "linux", locale: "en-US", homeDir: join(home, "other"), logger });

    // The service's own script, with /usr/bin/open replaced by a recorder.
    const workflow = JSON.parse((await exec("plutil", ["-convert", "json", "-o", "-", join(bundle, "document.wflow")])).stdout) as {
      actions: Array<{ action: { ActionParameters: { COMMAND_STRING: string } } }>;
    };
    const script = workflow.actions[0]!.action.ActionParameters.COMMAND_STRING;
    const recorder = join(home, "open-recorder.sh");
    await writeFile(recorder, `#!/bin/sh\nprintf '%s' "$1" > "${join(home, "opened-url.txt")}"\n`);
    await chmod(recorder, 0o755);
    const folder = join(home, "My Project & Co");
    await mkdir(folder);
    await writeFile(join(home, "notes.txt"), "not a folder");
    await exec("/bin/zsh", ["-c", script.replaceAll("/usr/bin/open", recorder), "service", join(home, "notes.txt"), folder]);
    const url = await readFile(join(home, "opened-url.txt"), "utf8");
    assert.equal(url, `orvlet://workspace/open?path=${encodeURIComponent(folder)}`);

    // Main: an external link asks first; Cancel opens nothing.
    const target = windowStandIn(41);
    electron.dialogAnswers.push(1);
    assert.equal(handleDeepLink(url, logger, { resolveApplicationWindow: () => target as never }), true);
    assert.match(electron.dialogs.at(-1)?.detail ?? "", /My Project & Co/u);
    assert.deepEqual(electron.sent, []);

    // Open folder: the window's renderer is not ready yet, so the request waits and is then delivered.
    electron.dialogAnswers.push(0);
    assert.equal(handleDeepLink(url, logger, { resolveApplicationWindow: () => target as never }), true);
    assert.deepEqual(electron.sent, [], "held until the renderer reports ready");
    deliverPendingDeepLink(target.webContents as never);
    assert.deepEqual(electron.sent.map((entry) => entry.payload), [folder]);
    // A ready renderer receives the next request at once.
    electron.dialogAnswers.push(0);
    handleDeepLink(url, logger, { resolveApplicationWindow: () => target as never });
    assert.deepEqual(electron.sent.map((entry) => entry.payload), [folder, folder]);

    // Network paths are refused before any file access or prompt; a missing folder is not opened.
    const dialogs = electron.dialogs.length;
    assert.equal(handleDeepLink(`orvlet://workspace/open?path=${encodeURIComponent("//fileserver/share")}`, logger, { resolveApplicationWindow: () => target as never }), false);
    assert.equal(electron.dialogs.length, dialogs);
    electron.dialogAnswers.push(0);
    assert.equal(handleDeepLink(`orvlet://workspace/open?path=${encodeURIComponent(join(home, "gone"))}`, logger, { resolveApplicationWindow: () => target as never }), false);
    assert.equal(electron.sent.length, 2);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
