// Run with: pnpm exec tsx --test tests/reveal-and-open-default-app.test.ts
// Reveal in file manager and open in the default app (specs/external-editor.md): Main's
// openPathInFileManager and openPathInDefaultApp, and the Finder entry of "Open in", on real files,
// folders and a symbolic link in a temporary folder. Electron's `shell` is a recording stand-in and
// the macOS `open` command is replaced by a recorder first on PATH, so nothing is launched.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

interface ShellStandIn {
  opened: string[];
  revealed: string[];
  openPathError: string;
}
const shell: ShellStandIn = { opened: [], revealed: [], openPathError: "" };
(globalThis as { __shellStandIn?: ShellStandIn }).__shellStandIn = shell;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") {
      const source = [
        "const s = globalThis.__shellStandIn;",
        "export const shell = {",
        "  openExternal: async (url) => { s.opened.push((await import('node:url')).fileURLToPath(url)); if (s.openPathError) throw Error(s.openPathError); },",
        "  openPath: async (path) => { s.opened.push(path); return s.openPathError; },",
        "  showItemInFolder: (path) => { s.revealed.push(path); },",
        "};",
        "export const app = { getPath: () => '/nonexistent', isPackaged: false };",
        "export class BrowserWindow {}",
        "export default { shell, app, BrowserWindow };",
      ].join("\n");
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

// Keep Main's logger and config lookups inside a scratch home.
const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-reveal-")));
process.env.HOME = join(root, "home");
process.env.ORVLET_ENV = "test";
process.env.ORVLET_E2E_RUNTIME_LOG_DIR = join(root, "logs");
await mkdir(process.env.HOME, { recursive: true });

// `open` recorder: logs its arguments; fails for paths containing "no-open".
const bin = join(root, "bin");
const openLog = join(root, "open.log");
await mkdir(bin);
await writeFile(
  join(bin, "open"),
  `#!/bin/sh\nprintf '%s\\n' "$*" >> '${openLog}'\ncase "$*" in *no-open*) exit 1;; esac\nexit 0\n`,
);
await chmod(join(bin, "open"), 0o755);
process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;

const { openPathInDefaultApp, openPathInFileManager } = await import("../packages/desktop/src/main/desktopMainIpcHelpers.ts");
const { openInEditor } = await import("../packages/desktop/src/main/openInEditor.ts");

const logger = { info: () => undefined, warn: () => undefined };
const openCalls = async () => (await readFile(openLog, "utf8").catch(() => "")).split("\n").filter(Boolean);

test.after(async () => {
  await rm(root, { recursive: true, force: true });
});

test("open in the default app resolves the real path and reports the system's error", async () => {
  const project = join(root, "project");
  await mkdir(project, { recursive: true });
  const file = join(project, "report.pdf");
  await writeFile(file, "%PDF-1.4\n");
  const link = join(root, "report-link.pdf");
  await symlink(file, link);

  shell.opened.length = 0;
  assert.deepEqual(await openPathInDefaultApp(`  ${link}  `, logger), { success: true });
  assert.deepEqual(shell.opened, [file], "the link is resolved and opened by its real path");

  shell.openPathError = "No application knows how to open this file";
  assert.deepEqual(await openPathInDefaultApp(file, logger), {
    success: false,
    error: "No application knows how to open this file",
  });
  shell.openPathError = "";

  shell.opened.length = 0;
  assert.deepEqual(await openPathInDefaultApp("   ", logger), { success: false, error: "empty path" });
  assert.deepEqual(shell.opened, [], "an empty path never reaches the shell");
});

test("reveal in the file manager opens the folder, falling back to Finder and then the shell", { skip: process.platform !== "darwin" }, async () => {
  const folder = join(root, "workspace");
  await mkdir(folder, { recursive: true });
  const before = (await openCalls()).length;
  shell.opened.length = 0;
  assert.deepEqual(await openPathInFileManager(`${folder}/`, logger), { success: true });
  assert.deepEqual((await openCalls()).slice(before), [folder]);
  assert.deepEqual(shell.opened, []);

  // `open` fails for this folder: `open -a Finder` is tried, then shell.openPath.
  const stubborn = join(root, "no-open-folder");
  await mkdir(stubborn);
  assert.deepEqual(await openPathInFileManager(stubborn, logger), { success: true });
  assert.deepEqual((await openCalls()).slice(before + 1), [stubborn, `-a Finder ${stubborn}`]);
  assert.deepEqual(shell.opened, [stubborn]);

  shell.openPathError = "The folder cannot be opened";
  assert.deepEqual(await openPathInFileManager(stubborn, logger), { success: false, error: "The folder cannot be opened" });
  shell.openPathError = "";

  assert.deepEqual(await openPathInFileManager("", logger), { success: false, error: "empty path" });
});

test("a bundle reveal never falls through to an open, even on failure", { skip: process.platform !== "darwin" }, async () => {
  const bundle = join(root, "no-open.workflow");
  const plain = join(root, "project");
  const link = join(root, "alias.action");
  await mkdir(bundle);
  await mkdir(plain, { recursive: true });
  await symlink(plain, link);
  shell.opened.length = 0;
  const before = (await openCalls()).length;
  assert.equal((await openPathInFileManager(bundle, logger)).success, false);
  assert.equal((await openPathInFileManager(link, logger)).success, true);
  assert.deepEqual((await openCalls()).slice(before), [`-R ${bundle}`, `-R ${plain}`]);
  assert.deepEqual(shell.opened, []);
});

test("the Finder entry of Open in reveals a file and opens a folder", async () => {
  const project = join(root, "finder-project");
  await mkdir(join(project, "src"), { recursive: true });
  const file = join(project, "src", "main.ts");
  await writeFile(file, "export {};\n");
  shell.revealed.length = 0;
  shell.opened.length = 0;
  assert.deepEqual(await openInEditor("finder", file), { success: true });
  assert.deepEqual(shell.revealed, [file]);
  assert.deepEqual(await openInEditor("finder", project), { success: true });
  assert.deepEqual(shell.opened, [project]);
  const refused = await openInEditor("finder", "relative/path.ts");
  assert.equal(refused.success, false);
  assert.deepEqual(shell.revealed, [file], "a relative path is refused before reaching Finder");
});
