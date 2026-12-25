// Real Electron acceptance for ledger rows 3168 (`orvlet project`), 3169 (`orvlet theme`) and 3171 (`orvlet open`,
// `orvlet app`, Settings → About → Command line); specs/project-theme-cli.md.
//   node --import tsx tests/project-theme-cli.row3168.electron.mjs
// The real desktop app (isolated HOME and profile, scripted model that only answers one fixture message) has one
// disposable project open. Settings → MCP → Use Orvlet from other apps is turned on through the real switch; the built CLI
// bundle adds, renames, removes and opens projects and sets themes in the existing window. Controls with the switch off
// show the commands refuse instead of failing quietly.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, chmod, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { startProjectCliSession } from "./fixtures/project-cli-session.mjs";

const output = process.env.ORVLET_TEST_OUT_DIR || `/tmp/orvlet-row3168-${process.pid}`;
const session = await startProjectCliSession({ name: "row3168", rows: [3168, 3169, 3171], output });
const { app, page, home, fixture, main, mainId, settingsDir, cli, item, settingsSwitch, check, shot, waitFor, report, desktop } = session;
try {
  // ── Row 3171: Settings → About → Command line ──
  const homeBin = join(home, ".local", "bin");
  const otherBin = join(home, "bin");
  await app.evaluate(({ dialog }) => {
    globalThis.__row3171Sheets = [];
    const original = dialog.showMessageBox;
    dialog.showMessageBox = async (...args) => {
      const options = args.at(-1);
      if (typeof options?.message === "string" && /orvlet command (in|from)/u.test(options.message)) {
        globalThis.__row3171Sheets.push({ message: options.message, detail: options.detail, buttons: options.buttons });
        return { response: globalThis.__row3171Answer ?? 1, checkboxChecked: false };
      }
      return original(...args);
    };
  });
  const answer = (response) => app.evaluate((_electron, value) => { globalThis.__row3171Answer = value; }, response);
  await session.gotoSection("about");
  const commandLine = page.getByTestId("settings-command-line");
  await commandLine.waitFor({ timeout: 20_000 });
  await shot(page, "3171-3-command-line.png");
  const installButton = page.getByTestId(`settings-command-line-install-${homeBin}`);
  const otherButton = page.getByTestId(`settings-command-line-install-${otherBin}`);
  await installButton.waitFor();
  assert.equal(await otherButton.isDisabled(), true, "a folder with someone else's orvlet cannot be chosen");
  assert.match(await commandLine.innerText(), /A different file named orvlet is here\. Orvlet will not replace it\./u);
  // Cancel in the sheet: nothing is written.
  await answer(1);
  await installButton.click();
  await commandLine.getByText("Nothing was changed.").waitFor();
  await access(join(homeBin, "orvlet")).then(() => assert.fail("cancelled install wrote a file"), () => undefined);
  // Confirm: the launcher appears.
  await answer(0);
  await installButton.click();
  await commandLine.getByText(`Installed ${join(homeBin, "orvlet")}.`).waitFor({ timeout: 20_000 });
  const sheets = await app.evaluate(() => globalThis.__row3171Sheets);
  report.commandLineSheets = sheets;
  assert.match(sheets.at(-1).message, /Install the orvlet command in /u);
  const launcherText = await readFile(join(homeBin, "orvlet"), "utf8");
  assert.match(launcherText, /Orvlet command line link/u);
  assert.equal(((await stat(join(homeBin, "orvlet"))).mode & 0o111) !== 0, true, "the launcher is executable");
  await page.getByTestId(`settings-command-line-remove-${homeBin}`).waitFor();
  await shot(page, "3171-4-installed.png");
  // The installed launcher runs the real CLI (the app's bridge is not needed to print usage).
  const viaLauncher = await new Promise((resolve) => {
    execFile(join(homeBin, "orvlet"), ["project", "--help"], { env: { ...fixture.env, PATH: `${homeBin}:${process.env.PATH}` } }, (error, stdout, stderr) =>
      resolve({ code: error ? error.code : 0, stdout, stderr }),
    );
  });
  report.viaLauncher = { code: viaLauncher.code, stderr: viaLauncher.stderr.replaceAll(home, "$HOME") };
  assert.equal(viaLauncher.code, 0, viaLauncher.stderr);
  assert.match(viaLauncher.stdout, /orvlet project add <path>/u);
  check("About → Command line: Cancel in the sheet wrote nothing; Install wrote the launcher; running it ran the real CLI (printed `orvlet project` usage)");
  // Never overwrite: the other folder's own file is untouched even when its install is forced through the IPC.
  const forced = await page.evaluate((folder) => window.orvlet.installCliLink({ folder }), otherBin);
  assert.equal(forced.ok, false);
  assert.equal(await readFile(join(otherBin, "orvlet"), "utf8"), "#!/bin/sh\necho somebody elses tool\n");
  const arbitrary = await page.evaluate((folder) => window.orvlet.installCliLink({ folder }), "/etc");
  assert.equal(arbitrary.ok, false);
  check("An existing orvlet file that Orvlet did not write was never replaced, and a folder the page did not list was refused");
  // Remove: only our launcher.
  await answer(0);
  await page.getByTestId(`settings-command-line-remove-${homeBin}`).click();
  await commandLine.getByText(`Removed ${join(homeBin, "orvlet")}.`).waitFor({ timeout: 20_000 });
  await access(join(homeBin, "orvlet")).then(() => assert.fail("launcher not removed"), () => undefined);
  assert.equal(await readFile(join(otherBin, "orvlet"), "utf8"), "#!/bin/sh\necho somebody elses tool\n");
  check("Remove deleted the launcher Orvlet wrote and left the other file alone");
  await page.getByTestId("settings-back-button").click();
  await page.getByTestId("v4-composer-input").waitFor();

  // Control: with the switch off, the commands refuse and change nothing.
  let result = await cli(["project", "add", join(home, "never-added")]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /not running, or “Use Orvlet from other apps” is off/u);
  result = await cli(["theme", "set", "slate"]);
  assert.equal(result.code, 1);
  check("Control: with Use Orvlet from other apps off, `project add` and `theme set` refuse with the actionable message and exit 1");

  await settingsSwitch(true);
  check("Use Orvlet from other apps was turned on in the real Settings; the private bridge file exists");

  // ── Row 3168: project add / list ──
  const projA = join(home, "orchard");
  const projB = join(home, "meadow");
  await mkdir(join(projA, "src"), { recursive: true });
  await mkdir(projB, { recursive: true });
  await writeFile(join(projA, "keep.txt"), "my file\n");
  const realA = await realpath(projA);
  const realB = await realpath(projB);
  result = await cli(["project", "list", "--json"]);
  assert.equal(result.code, 0, result.stderr);
  assert.ok(JSON.parse(result.stdout).projects.some((entry) => entry.workspace === mainId), "the fixture project is listed");
  result = await cli(["project", "add", projA]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, realA, "add prints the project id");
  await item(realA).waitFor({ timeout: 20_000 });
  check(`\`orvlet project add\` registered the folder and printed its id; the project appeared in the real sidebar`);
  await shot(page, "3168-1-added.png");
  result = await cli(["project", "add", projA, "--json"]);
  assert.deepEqual({ ...JSON.parse(result.stdout), name: undefined }, { ok: true, id: realA, name: undefined, added: false });
  assert.equal(await item(realA).count(), 1, "still one sidebar entry");
  check("Adding the same folder again returned the same id with added=false and made no second entry");

  // ── a task in the project so removal can be shown to leave history ──
  await item(realA).click();
  const composer = page.getByTestId("v4-composer-input");
  await composer.click();
  await page.keyboard.type("Orchard history marker");
  await page.keyboard.press("Enter");
  await page.getByText("Fixture reply.").first().waitFor({ timeout: 60_000 });
  check("A real task ran in the added project (the scripted model answered)");

  // ── rename ──
  result = await cli(["project", "rename", realA, "Orchard Renamed"]);
  assert.equal(result.code, 0, result.stderr);
  await waitFor(async () => (await item(realA).innerText()).includes("Orchard Renamed"), "renamed in the sidebar");
  result = await cli(["project", "rename", projA, "Second Name"]);
  assert.equal(result.code, 0, result.stderr);
  await waitFor(async () => (await item(realA).innerText()).includes("Second Name"), "renamed by path");
  await shot(page, "3168-2-renamed.png");
  const settings = JSON.parse(await readFile(join(settingsDir, "setting.json"), "utf8"));
  assert.equal(settings.projectDisplayNames?.[realA], "Second Name", "the display name is saved in the app settings");
  result = await cli(["project", "rename", realA, ""]);
  assert.equal(result.code, 0, result.stderr);
  await waitFor(async () => (await item(realA).innerText()).includes("orchard"), "folder name restored");
  check("`project rename` changed the sidebar name by id and by path, saved it in the settings, and an empty name restored the folder name");
  result = await cli(["project", "rename", join(home, "unknown-project"), "x"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Unknown project/u);
  result = await cli(["project", "remove", "no-such-id"]);
  assert.equal(result.code, 1);
  check("Unknown ids and paths exit 1 for rename and remove");

  // ── remove: files and history stay ──
  result = await cli(["project", "remove", realA]);
  assert.equal(result.code, 0, result.stderr);
  await item(realA).waitFor({ state: "detached", timeout: 20_000 });
  assert.equal(await readFile(join(projA, "keep.txt"), "utf8"), "my file\n", "the folder's files are untouched");
  await shot(page, "3168-3-removed.png");
  result = await cli(["project", "add", projA]);
  assert.equal(result.code, 0, result.stderr);
  await item(realA).waitFor({ timeout: 20_000 });
  await item(realA).click();
  await page.getByText("Orchard history marker").first().waitFor({ timeout: 30_000 });
  check("`project remove` forgot the project without touching its files; re-adding it brought the earlier task history back");
  await shot(page, "3168-4-history-back.png");

  // ── Row 3169: theme ──
  const colorVar = () => page.evaluate(() => document.documentElement.style.getPropertyValue("--color-background"));
  result = await cli(["theme", "show", "--json"]);
  assert.equal(result.code, 0, result.stderr);
  const before = JSON.parse(result.stdout);
  assert.equal(before.colorTheme, "clean");
  assert.ok(before.available.includes("slate") && !before.available.includes("custom"));
  const seaFile = join(home, "sea.json");
  await writeFile(seaFile, JSON.stringify({ name: "Sea", light: { background: "#123456", foreground: "#fefefe" }, dark: { background: "#123456", foreground: "#fefefe" } }));
  result = await cli(["theme", "set", seaFile]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Theme: custom \(Sea\)/u);
  await waitFor(async () => (await colorVar()) === "#123456", "custom theme applied in the window");
  await shot(page, "3169-1-custom.png");
  const saved = JSON.parse(await readFile(join(settingsDir, "setting.json"), "utf8")).appearancePreferences;
  assert.equal(saved.colorTheme, "custom");
  assert.equal(saved.customTheme.name, "Sea");
  result = await cli(["theme", "show", "--json"]);
  assert.deepEqual({ ...JSON.parse(result.stdout), available: undefined }, { ok: true, colorTheme: "custom", customThemeName: "Sea", slotOverrides: false, available: undefined });
  check("`theme set file.json` validated and installed the theme: the window applied it, the settings saved it, and `theme show` reports it");
  const badFile = join(home, "bad.json");
  await writeFile(badFile, JSON.stringify({ name: "Bad", light: { background: "nope" } }));
  result = await cli(["theme", "set", badFile]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Invalid theme/u);
  result = await cli(["theme", "set", join(home, "missing.json")]);
  assert.equal(result.code, 1);
  result = await cli(["theme", "set", "no-such-theme"]);
  assert.equal(result.code, 1);
  assert.equal(await colorVar(), "#123456", "rejected themes changed nothing");
  check("An invalid file, an unreadable file and an unknown id each exit 1 and leave the applied theme alone");
  result = await cli(["theme", "set", "slate"]);
  assert.equal(result.code, 0, result.stderr);
  await waitFor(async () => (await colorVar()) !== "#123456", "built-in theme applied");
  result = await cli(["theme", "clear"]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Theme: clean/u);
  assert.equal(JSON.parse(await readFile(join(settingsDir, "setting.json"), "utf8")).appearancePreferences.colorTheme, "clean");
  check("`theme set slate` switched to a built-in theme and `theme clear` returned to the default; both were saved");

  // A failed settings write rolls back the install. The settings folder is made read-only for the one call.
  await chmod(settingsDir, 0o555);
  const settingsFile = join(settingsDir, "setting.json");
  await chmod(settingsFile, 0o444);
  try {
    result = await cli(["theme", "set", seaFile]);
  } finally {
    await chmod(settingsDir, 0o755);
    await chmod(settingsFile, 0o644);
  }
  report.rollback = { code: result.code, stderr: result.stderr };
  assert.equal(result.code, 1, "the failed write is reported");
  assert.match(result.stderr, /Nothing was changed/u);
  await waitFor(async () => (await colorVar()) !== "#123456", "rolled back in the window");
  const after = JSON.parse(await readFile(settingsFile, "utf8")).appearancePreferences;
  assert.equal(after.colorTheme, "clean");
  assert.equal(after.customTheme?.name, "Sea", "only the earlier install remains; nothing half-written");
  check("When the settings write failed, `theme set` exited 1 saying nothing changed and the window put the previous theme back");

  // ── Row 3171: open and app ──
  const nested = join(main, "pkg", "deep");
  await mkdir(nested, { recursive: true });
  await item(realA).click();
  result = await cli(["open", nested]);
  assert.equal(result.code, 0, result.stderr);
  const windowsBefore = app.windows().length;
  assert.match(result.stdout, new RegExp(mainId.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"));
  assert.equal(app.windows().length, windowsBefore, "no second window or engine was started");
  report.afterOpenNestedActive = await item(mainId).evaluate((node) => ({ ariaCurrent: node.getAttribute("aria-current"), selected: node.getAttribute("data-active") ?? node.getAttribute("aria-selected") }));
  await shot(page, "3171-1-open.png");
  result = await cli(["open", join(home, "not-a-project")], { cwd: home });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /does not exist|No open project contains/u);
  await mkdir(join(home, "unregistered"), { recursive: true });
  result = await cli(["open", join(home, "unregistered")]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /No open project contains this folder/u);
  check("`orvlet open <nested folder>` showed the project that contains it in the existing window; an unregistered folder exits 1 and names the fix");
  result = await cli(["open", main], { env: { SSH_CONNECTION: "10.0.0.1 22 10.0.0.2 22" } });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /SSH session/u);
  check("Over SSH, `open` refuses with an explanation and sends nothing");

  result = await cli(["app", projB]);
  assert.equal(result.code, 1, "no terminal and no --yes: not added");
  assert.equal(await item(realB).count(), 0);
  result = await cli(["app", projB, "--yes"]);
  assert.equal(result.code, 0, result.stderr);
  await item(realB).waitFor({ timeout: 20_000 });
  // A newly added folder asks for folder trust, as it does when added from the sidebar; answer it like the user would.
  const trustPrompt = page.getByRole("button", { name: "Trust", exact: true });
  if (await trustPrompt.waitFor({ timeout: 10_000 }).then(() => true, () => false)) await trustPrompt.click();
  await page.getByTestId("v4-composer-input").waitFor();
  assert.equal(((await page.getByTestId("v4-composer-input").innerText()) || "").trim(), "", "the new-task draft is empty; nothing was sent");
  await shot(page, "3171-2-app.png");
  check("`orvlet app <folder>` without a confirmation added nothing; with --yes it added the project and opened an empty new-task draft");

  // Bridge off again: open on an app that is running but has the switch off says so and does not launch a second app.
  await settingsSwitch(false);
  result = await cli(["open", main], { env: { ORVLET_APP_PROCESS: "Finder", ORVLET_APP_PATH: "/nonexistent/Orvlet.app" }, bridge: true });
  report.offOpen = result;
  assert.equal(result.code, 1);
  assert.match(result.stderr, /is off\. Turn it on in Settings|not running, or “Use Orvlet from other apps” is off/u);
  result = await cli(["app", main]);
  assert.equal(result.code, 1);
  check("With the switch off, `open` and `app` exit 1 with an actionable message and do not start anything");
  assert.deepEqual(desktop.pageErrors, []);
} catch (error) {
  report.errors.push(error.stack || String(error));
  await page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  await chmod(settingsDir, 0o755).catch(() => {});
  await chmod(join(settingsDir, "setting.json"), 0o644).catch(() => {});
  await session.finish();
}
