// Run with: pnpm exec tsx --test packages/desktop/test/executableOpenGuard.row3310.test.ts
// Pure-CPU verification for row #3310 (specs/external-editor.md):
// Executable & script-runner confirmation guard before shell.openPath across
// executableOpenGuard.ts, localFileAction.ts, desktopMainIpcHelpers.ts, and openInEditor.ts.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import type { MessageBoxOptions } from "electron";

interface ElectronTestHarness {
  openedPaths: string[];
  externalUrls: string[];
  revealedPaths: string[];
  dialogResponse: number;
  dialogThrow: boolean;
  dialogAvailable: boolean;
  dialogCalls: MessageBoxOptions[];
}

const harness: ElectronTestHarness = {
  openedPaths: [],
  externalUrls: [],
  revealedPaths: [],
  dialogResponse: 0,
  dialogThrow: false,
  dialogAvailable: true,
  dialogCalls: [],
};
(globalThis as { __execGuardHarness?: ElectronTestHarness }).__execGuardHarness = harness;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") {
      const source = [
        "import { fileURLToPath } from 'node:url';",
        "const h = globalThis.__execGuardHarness;",
        "export const shell = {",
        "  openPath: async (filePath) => { h.openedPaths.push(filePath); return ''; },",
        "  showItemInFolder: (filePath) => { h.revealedPaths.push(filePath); },",
        "  openExternal: async (url) => { h.externalUrls.push(url); h.openedPaths.push(fileURLToPath(url)); },",
        "};",
        "export const BrowserWindow = {",
        "  getFocusedWindow: () => null,",
        "  fromWebContents: () => null,",
        "};",
        "export const dialog = {",
        "  get showMessageBox() {",
        "    if (!h.dialogAvailable) return undefined;",
        "    return async (...args) => {",
        "      const opts = args.length === 2 ? args[1] : args[0];",
        "      h.dialogCalls.push(opts);",
        "      if (h.dialogThrow) throw new Error('dialog unavailable');",
        "      return { response: h.dialogResponse, checkboxChecked: false };",
        "    };",
        "  },",
        "};",
        "export const app = { getPath: () => '/nonexistent', isPackaged: false };",
        "export default { shell, BrowserWindow, dialog, app };",
      ].join("\n");
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { openedPaths, revealedPaths, dialogCalls } = harness;

const {
  buildExecutableFileOpenDialogOptions,
  createExecutableFileOpenConfirmer,
  hasBidiSpoofingChars,
  isExecutableFilePath,
  isScriptRunnerApplication,
  normalizeExecutableFileExtension,
  sanitizeDialogDisplayName,
} = await import("../src/main/file-open-apps/executableOpenGuard.js");
const { openPathInDefaultApp, openPathInFileManager } = await import(
  "../src/main/desktopMainIpcHelpers.js"
);
const { runLocalFileAction } = await import("../src/main/localFileAction.js");
const { openInEditor } = await import("../src/main/openInEditor.js");

const logger = { info: () => undefined, warn: () => undefined };

test("classifies direct executable/script extensions on macOS and Linux and ignores safe non-executable files", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-exec-guard-")));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  const macExecutables = [
    "run.command",
    "RUN.COMMAND",
    "shell.terminal",
    "App.app",
    "script.scpt",
    "bundle.scptd",
    "auto.applescript",
    "flow.workflow",
    "installer.pkg",
    "meta.mpkg",
    "link.inetloc",
    "site.webloc",
    "profile.mobileconfig",
    "tool.jar",
    "launch.desktop",
    "build.sh",
    "run.bash",
    "init.zsh",
    "old.csh",
    "k.ksh",
    "f.fish",
    "Bundle.AppImage",
    "setup.run",
    "prog.bin",
    "main.py",
    "task.rb",
    "parse.pl",
    "mod.mjs",
    "mod.cjs",
    "index.js",
    "app.ts",
    "win.ps1",
    "win.bat",
    "win.cmd",
    "win.exe",
  ];

  for (const name of macExecutables) {
    const filePath = join(dir, name);
    await writeFile(filePath, "data\n");
    assert.equal(await isExecutableFilePath(filePath, "darwin"), true, `darwin should flag ${name}`);
  }

  for (const name of ["launch.desktop", "build.sh", "Bundle.AppImage", "setup.run", "main.py", "tool.jar", "app.ts"]) {
    const filePath = join(dir, name);
    assert.equal(await isExecutableFilePath(filePath, "linux"), true, `linux should flag ${name}`);
  }
  // macOS-specific web/config types are not Linux executable extensions
  assert.equal(await isExecutableFilePath(join(dir, "site.webloc"), "linux"), false);

  // Safe non-executable files (mode 0o644) must NOT trigger confirmation
  for (const safeName of ["README.md", "diagram.png", "report.pdf", "notes.txt", "data.json"]) {
    const safePath = join(dir, safeName);
    await writeFile(safePath, "content\n", { mode: 0o644 });
    assert.equal(await isExecutableFilePath(safePath, "darwin"), false, `darwin should allow ${safeName}`);
    assert.equal(await isExecutableFilePath(safePath, "linux"), false, `linux should allow ${safeName}`);
  }

  // Plain directory (mode 0o755 with POSIX search bit) must NOT be flagged as executable
  const plainDir = join(dir, "plain-folder");
  await mkdir(plainDir, { mode: 0o755 });
  assert.equal(await isExecutableFilePath(plainDir, "darwin"), false);
  assert.equal(await isExecutableFilePath(plainDir, "linux"), false);

  // macOS .app bundle directory MUST be flagged on darwin
  const appBundle = join(dir, "Evil.app");
  await mkdir(appBundle, { mode: 0o755 });
  assert.equal(await isExecutableFilePath(appBundle, "darwin"), true);
});

test("detects POSIX executable bit, symlinks to executables, and NFKC lookalike extensions", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-exec-symlink-")));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  // Extensionless regular file: non-executable vs executable bit (+x)
  const plainNoExt = join(dir, "plain-data");
  await writeFile(plainNoExt, "hello\n", { mode: 0o644 });
  assert.equal(await isExecutableFilePath(plainNoExt, "darwin"), false);

  const execBinary = join(dir, "native-binary");
  await writeFile(execBinary, "#!/bin/sh\necho hi\n");
  await chmod(execBinary, 0o755);
  assert.equal(await isExecutableFilePath(execBinary, "darwin"), true);
  assert.equal(await isExecutableFilePath(execBinary, "linux"), true);

  // Symlink disguised as .txt pointing to .command -> flagged
  const payload = join(dir, "payload.command");
  await writeFile(payload, "echo boom\n", { mode: 0o644 });
  const disguisedLink = join(dir, "readme.txt");
  await symlink(payload, disguisedLink);
  assert.equal(await isExecutableFilePath(disguisedLink, "darwin"), true);

  // Symlink named .command pointing to harmless .txt -> still flagged
  const harmless = join(dir, "harmless.txt");
  await writeFile(harmless, "safe\n", { mode: 0o644 });
  const execNamedLink = join(dir, "tricky.command");
  await symlink(harmless, execNamedLink);
  assert.equal(await isExecutableFilePath(execNamedLink, "darwin"), true);

  // Symlink pointing to extensionless +x binary -> flagged
  const binLink = join(dir, "notes.md");
  await symlink(execBinary, binLink);
  assert.equal(await isExecutableFilePath(binLink, "darwin"), true);

  // Symlink pointing to safe .pdf -> NOT flagged
  const pdf = join(dir, "report.pdf");
  await writeFile(pdf, "%PDF-1.4\n", { mode: 0o644 });
  const pdfLink = join(dir, "latest.pdf");
  await symlink(pdf, pdfLink);
  assert.equal(await isExecutableFilePath(pdfLink, "darwin"), false);

  // NFKC full-width lookalike extensions (escaped Unicode so source stays ASCII/English-only)
  const fullwidthCommand = `launch.\uFF43\uFF4F\uFF4D\uFF4D\uFF41\uFF4E\uFF44`;
  const fullwidthDotSh = `run\uFF0E\uFF53\uFF48`;
  assert.equal(normalizeExecutableFileExtension(fullwidthCommand), "command");
  assert.equal(normalizeExecutableFileExtension(fullwidthDotSh), "sh");
  assert.equal(normalizeExecutableFileExtension("/tmp/evil.command "), "command");
  assert.equal(normalizeExecutableFileExtension("/tmp/evil.command."), "command");
  assert.equal(await isExecutableFilePath(join(dir, fullwidthCommand), "darwin"), true);
  assert.equal(await isExecutableFilePath(join(dir, fullwidthDotSh), "linux"), true);
});

test("identifies macOS script-runner bundle IDs and leaves non-runners and Linux alone", () => {
  for (const id of [
    "com.apple.Terminal",
    "com.googlecode.iterm2",
    "com.apple.ScriptEditor2",
    "com.apple.Automator",
    "com.mitchellh.ghostty",
    "dev.warp.warp-stable",
    "darwin-bundle:com.apple.terminal",
    "darwin-bundle:com.googlecode.iterm2",
    "darwin-bundle:com.apple.scripteditor2",
    "darwin-bundle:com.apple.automator",
  ]) {
    assert.equal(isScriptRunnerApplication(id, "darwin"), true, `expected ${id} to match on darwin`);
    assert.equal(isScriptRunnerApplication(id, "linux"), false, `expected ${id} not to match on linux`);
  }

  for (const safeId of ["com.apple.Preview", "com.microsoft.VSCode", "com.apple.TextEdit", "", undefined]) {
    assert.equal(isScriptRunnerApplication(safeId, "darwin"), false);
  }
});

test("confirmation dialog defaults to Cancel/Escape and fails closed when declined, throwing, or unavailable", async () => {
  const opts = buildExecutableFileOpenDialogOptions("/tmp/project/deploy.command");
  assert.equal(opts.type, "warning");
  assert.equal(opts.title, "Orvlet");
  assert.deepEqual(opts.buttons, ["Cancel", "Open anyway"]);
  assert.equal(opts.defaultId, 0);
  assert.equal(opts.cancelId, 0);
  assert.equal(opts.noLink, true);
  assert.match(opts.detail ?? "", /deploy\.command/);

  const confirmer = createExecutableFileOpenConfirmer();

  // Default button (0 = Cancel) rejects
  dialogCalls.length = 0;
  harness.dialogResponse = 0;
  harness.dialogThrow = false;
  harness.dialogAvailable = true;
  assert.equal(await confirmer("/tmp/project/deploy.command"), false);
  assert.equal(dialogCalls.length, 1);

  // Explicit user confirmation (1 = Open anyway) approves
  harness.dialogResponse = 1;
  assert.equal(await confirmer("/tmp/project/deploy.command"), true);

  // Dialog error fails closed
  harness.dialogThrow = true;
  assert.equal(await confirmer("/tmp/project/deploy.command"), false);
  harness.dialogThrow = false;

  // Missing dialog fails closed
  harness.dialogAvailable = false;
  assert.equal(await confirmer("/tmp/project/deploy.command"), false);
  harness.dialogAvailable = true;
});

test("wires guard before default file handoff in desktopMainIpcHelpers, localFileAction, and openInEditor", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-exec-wiring-")));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  const cmdFile = join(dir, "run.command");
  const shFile = join(dir, "build.sh");
  const pdfFile = join(dir, "report.pdf");
  const linkToCmd = join(dir, "notes.txt");
  const plainFolder = join(dir, "folder");
  const appBundle = join(dir, "Helper.app");
  await writeFile(cmdFile, "echo hi\n", { mode: 0o644 });
  await writeFile(shFile, "#!/bin/sh\n", { mode: 0o644 });
  await writeFile(pdfFile, "%PDF-1.4\n", { mode: 0o644 });
  await symlink(cmdFile, linkToCmd);
  await mkdir(plainFolder, { mode: 0o755 });
  await mkdir(appBundle, { mode: 0o755 });

  // 1. openPathInDefaultApp: Cancel blocks shell.openPath; Confirm allows it; safe file skips dialog
  openedPaths.length = 0;
  const prompted: string[] = [];
  assert.deepEqual(
    await openPathInDefaultApp(cmdFile, logger, {
      platform: "darwin",
      confirmExecutableOpen: async (p) => {
        prompted.push(p);
        return false;
      },
    }),
    { success: true, cancelled: true },
  );
  assert.deepEqual(openedPaths, []);
  assert.deepEqual(prompted, [cmdFile]);

  // Symlink pointing to .command prompts with resolved executable target and blocks on Cancel
  prompted.length = 0;
  assert.deepEqual(
    await openPathInDefaultApp(linkToCmd, logger, {
      platform: "darwin",
      confirmExecutableOpen: async (p) => {
        prompted.push(p);
        return false;
      },
    }),
    { success: true, cancelled: true },
  );
  assert.deepEqual(openedPaths, []);
  assert.deepEqual(prompted, [cmdFile]);

  // Explicit confirmation opens the path
  assert.deepEqual(
    await openPathInDefaultApp(cmdFile, logger, {
      platform: "darwin",
      confirmExecutableOpen: async () => true,
    }),
    { success: true },
  );
  assert.deepEqual(openedPaths, [cmdFile]);

  // Safe file does not invoke confirmer
  openedPaths.length = 0;
  let safePrompted = false;
  assert.deepEqual(
    await openPathInDefaultApp(pdfFile, logger, {
      platform: "darwin",
      confirmExecutableOpen: async () => {
        safePrompted = true;
        return false;
      },
    }),
    { success: true },
  );
  assert.equal(safePrompted, false);
  assert.deepEqual(openedPaths, [pdfFile]);

  harness.externalUrls.length = 0;
  // 2. openPathInFileManager (Linux desktop handoff): executable blocked on Cancel, plain dir opens
  openedPaths.length = 0;
  assert.deepEqual(
    await openPathInFileManager(shFile, logger, {
      platform: "linux",
      confirmExecutableOpen: async () => false,
    }),
    { success: true, cancelled: true },
  );
  assert.deepEqual(openedPaths, []);
  assert.deepEqual(
    await openPathInFileManager(plainFolder, logger, {
      platform: "linux",
      confirmExecutableOpen: async () => assert.fail("plain folder should not prompt"),
    }),
    { success: true },
  );
  assert.deepEqual(openedPaths, [plainFolder]);
  const escaped = join(dir, "safe space#%20.pdf");
  await writeFile(escaped, "test");
  assert.deepEqual(await openPathInDefaultApp(escaped, logger, { platform: "linux" }), { success: true });
  assert.equal((await openPathInDefaultApp(escaped + ".missing", logger, { platform: "linux" })).success, false);
  assert.deepEqual(harness.externalUrls, [plainFolder, escaped].map(path => pathToFileURL(path).href));

  // 3. runLocalFileAction: action "open" guards executables; "reveal" does not prompt; safe file opens directly
  const fakeSender = {} as never;
  harness.externalUrls.length = 0;
  for (const allowed of [false, true]) {
    const result = await runLocalFileAction(fakeSender, { action: "open", path: shFile }, {
      platform: "linux",
      confirmExecutableOpen: async () => allowed,
    });
    assert.deepEqual(result, allowed ? { ok: true } : { ok: true, cancelled: true });
    assert.deepEqual(harness.externalUrls, allowed ? [pathToFileURL(shFile).href] : []);
  }
  openedPaths.length = 0;
  revealedPaths.length = 0;
  assert.deepEqual(
    await runLocalFileAction(
      fakeSender,
      { action: "open", path: shFile },
      { platform: "darwin", confirmExecutableOpen: async () => false },
    ),
    { ok: true, cancelled: true },
  );
  assert.deepEqual(openedPaths, []);

  assert.deepEqual(
    await runLocalFileAction(
      fakeSender,
      { action: "open", path: shFile },
      { platform: "darwin", confirmExecutableOpen: async () => true },
    ),
    { ok: true },
  );
  assert.deepEqual(openedPaths, [shFile]);

  openedPaths.length = 0;
  assert.deepEqual(
    await runLocalFileAction(
      fakeSender,
      { action: "open", path: pdfFile },
      { platform: "darwin", confirmExecutableOpen: async () => assert.fail("safe file should not prompt") },
    ),
    { ok: true },
  );
  assert.deepEqual(openedPaths, [pdfFile]);

  assert.deepEqual(
    await runLocalFileAction(
      fakeSender,
      { action: "reveal", path: cmdFile },
      { platform: "darwin", confirmExecutableOpen: async () => assert.fail("reveal should not prompt") },
    ),
    { ok: true },
  );
  assert.deepEqual(revealedPaths, [cmdFile]);

  // Finder reveals launchable packages. A script-like suffix on a plain project folder is harmless.
  openedPaths.length = 0;
  revealedPaths.length = 0;
  const alias = join(dir, "linked-project");
  const workflow = join(dir, "Build.workflow");
  const custom = join(dir, "PackagedProject");
  const dotted = join(dir, "next.js");
  await mkdir(dotted);
  await mkdir(workflow);
  await mkdir(join(custom, "Contents"), { recursive: true });
  await writeFile(join(custom, "Contents", "Info.plist"), "");
  await symlink(appBundle, alias);
  const packages = [appBundle, workflow, custom, alias];
  for (const target of [...packages, plainFolder, dotted]) {
    assert.deepEqual(
      await openInEditor("finder", target, undefined, {
        platform: "darwin",
        confirmExecutableOpen: async () => assert.fail("Finder should not request execution permission"),
      }),
      { success: true },
    );
  }
  assert.deepEqual(revealedPaths, packages);
  assert.deepEqual(openedPaths, [plainFolder, dotted]);

  // Finder reveals regular files. Use a directory to exercise its non-Mac openPath branch.
  const linuxFolder = join(dir, "demo.desktop");
  await mkdir(linuxFolder);
  for (const allow of [false, true]) {
    const expected = allow ? { success: true } : { success: true, cancelled: true };
    const seen: string[] = [];
    const confirmExecutableOpen = async (target: string) => {
      seen.push(target);
      return allow;
    };
    openedPaths.length = 0;
    harness.externalUrls.length = 0;
    assert.deepEqual(await openInEditor("finder", linuxFolder, undefined, {
      platform: "linux", confirmExecutableOpen,
    }), expected);
    assert.deepEqual(await openPathInDefaultApp(appBundle, logger, {
      platform: "darwin", confirmExecutableOpen,
    }), expected);
    assert.deepEqual(seen, [linuxFolder, appBundle]);
    assert.deepEqual(harness.externalUrls, allow ? [pathToFileURL(linuxFolder).href] : []);
    assert.deepEqual(openedPaths, allow ? seen : []);
  }

  // Opening a file in macOS Terminal (script runner) prompts even for a .pdf file and blocks on Cancel
  let terminalPrompted = false;
  assert.deepEqual(
    await openInEditor("terminal", pdfFile, undefined, {
      platform: "darwin",
      confirmExecutableOpen: async () => {
        terminalPrompted = true;
        return false;
      },
    }),
    { success: true, cancelled: true },
  );
  assert.equal(terminalPrompted, true);
});

test("guards Unicode RLO/bidi spoofing, extensionless shebang scripts, and all macOS bundle directories", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-exec-extra-")));
  t.after(async () => rm(dir, { recursive: true, force: true }));

  // 1. Unicode RLO (U+202E) and bidi control spoofing in filenames and symlink targets
  const rloCommand = join(dir, "invoice\u202Efdp.command");
  const rloDisguisedPdf = join(dir, "report\u202Etxt.pdf");
  const lriFile = join(dir, "notes\u2066safe.txt");
  const rlmFile = join(dir, "doc\u200F.md");
  for (const p of [rloCommand, rloDisguisedPdf, lriFile, rlmFile]) {
    await writeFile(p, "content\n", { mode: 0o644 });
    assert.equal(hasBidiSpoofingChars(p), true);
    assert.equal(await isExecutableFilePath(p, "darwin"), true);
    assert.equal(await isExecutableFilePath(p, "linux"), true);
  }
  // Safe-named symlink pointing to a bidi-spoofed target is also flagged
  const symlinkToRlo = join(dir, "clean.pdf");
  await symlink(rloDisguisedPdf, symlinkToRlo);
  assert.equal(await isExecutableFilePath(symlinkToRlo, "darwin"), true);

  // Dialog display name strips bidi control chars so RLO cannot spoof the confirmation box
  assert.equal(hasBidiSpoofingChars(sanitizeDialogDisplayName(rloCommand)), false);
  const rloDialog = buildExecutableFileOpenDialogOptions(rloCommand);
  assert.equal(hasBidiSpoofingChars(rloDialog.detail ?? ""), false);
  assert.match(rloDialog.detail ?? "", /invoicefdp\.command/);

  // openPathInDefaultApp and runLocalFileAction block RLO-spoofed files on Cancel
  openedPaths.length = 0;
  assert.deepEqual(
    await openPathInDefaultApp(rloDisguisedPdf, logger, {
      platform: "darwin",
      confirmExecutableOpen: async () => false,
    }),
    { success: true, cancelled: true },
  );
  assert.deepEqual(openedPaths, []);

  // 2. Extensionless regular files with `#!` shebang header (even mode 0o644 without +x!)
  const shebangSh = join(dir, "run-task");
  await writeFile(shebangSh, "#!/bin/sh\necho hi\n", { mode: 0o644 });
  assert.equal(await isExecutableFilePath(shebangSh, "darwin"), true);
  assert.equal(await isExecutableFilePath(shebangSh, "linux"), true);

  const shebangPy = join(dir, "helper-script");
  await writeFile(shebangPy, "#!/usr/bin/env python3\nprint('ok')\n", { mode: 0o644 });
  const linkToShebang = join(dir, "doc-note.txt");
  await symlink(shebangPy, linkToShebang);
  assert.equal(await isExecutableFilePath(linkToShebang, "darwin"), true);

  // Extensionless regular file without shebang and without +x stays non-executable
  const plainLicense = join(dir, "LICENSE");
  await writeFile(plainLicense, "Apache License 2.0\n", { mode: 0o644 });
  assert.equal(await isExecutableFilePath(plainLicense, "darwin"), false);
  assert.equal(await isExecutableFilePath(plainLicense, "linux"), false);

  // runLocalFileAction blocks extensionless shebang script on Cancel
  const fakeSender = {} as never;
  openedPaths.length = 0;
  assert.deepEqual(
    await runLocalFileAction(
      fakeSender,
      { action: "open", path: shebangSh },
      { platform: "darwin", confirmExecutableOpen: async () => false },
    ),
    { ok: true, cancelled: true },
  );
  assert.deepEqual(openedPaths, []);

  // 3. All macOS executable bundle directories (.app, .workflow, .scptd, .action, .pkg, .mpkg)
  for (const bundleName of [
    "Dropper.app",
    "Auto.workflow",
    "ScriptBundle.scptd",
    "Quick.action",
    "Install.pkg",
    "Meta.mpkg",
  ]) {
    const bundleDir = join(dir, bundleName);
    await mkdir(bundleDir, { mode: 0o755 });
    assert.equal(await isExecutableFilePath(bundleDir, "darwin"), true, `darwin should flag ${bundleName}`);
    assert.equal(await isExecutableFilePath(`${bundleDir}/`, "darwin"), true, `trailing slash ${bundleName}/`);
  }
  const symlinkToWorkflow = join(dir, "project-folder-link");
  await symlink(join(dir, "Auto.workflow"), symlinkToWorkflow);
  assert.equal(await isExecutableFilePath(symlinkToWorkflow, "darwin"), true);
});
