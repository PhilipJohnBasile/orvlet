// Disposable desktop profile only. Intercept the native picker and reveal call so Finder is untouched.
import { mkdir, readdir, realpath } from "node:fs/promises";
import { assert, join, readFile, runRealApp, waitFor, writeFile } from "./trd-real-app-common.mjs";
import { replaceTestSettings } from "./desktop-settings-corruption.mjs";

await runRealApp({
  name: "desktop-settings-retry",
  scope: "Real Settings UI and Host on an isolated profile, with a recorded folder picker and Finder request",
  settings: { httpProxyNoProxy: "initial.invalid", terminalFontFamily: "Initial Mono" },
  run: async ({ app, page, fixture, check, shot, directory }) => {
    const by = (id) => page.getByTestId(id);
    page.setDefaultTimeout(12000);
    const file = join(fixture.home, ".orvlet/v2/setting.json");
    const target = join(directory, "empty-destination");
    await mkdir(target);
    await by("v4-composer-input").waitFor({ timeout: 40_000 });
    const malformed = '{"invalid": ';
    const settings = JSON.parse(await replaceTestSettings(file, malformed));
    const capture = join(directory, "finder-arguments.txt");
    const shim = join(directory, "bin");
    await mkdir(shim);
    await writeFile(join(shim, "open"), '#!/bin/sh\nprintf "%s\\n" "$@" > "$ORVLET_TEST_OPEN_ARGS"\n', { mode: 0o755 });
    await app.evaluate(({ dialog }, { path, shim, capture }) => {
      process.env.PATH = shim + ":" + process.env.PATH;
      process.env.ORVLET_TEST_OPEN_ARGS = capture;
      globalThis.__settingsProbe = { picks: 0 };
      dialog.showOpenDialog = async () => {
        globalThis.__settingsProbe.picks++;
        return { canceled: false, filePaths: [path] };
      };
    }, { path: target, shim, capture });
    await by("task-settings-button").click();
    const warning = by("settings-file-unreadable-banner");
    await warning.waitFor({ timeout: 20_000 });
    await shot("warning");
    await by("settings-file-unreadable-show").click();
    await waitFor(async () => (await readFile(capture, "utf8").catch(() => "")).length > 0, "Show file action", 5_000);
    assert.deepEqual((await readFile(capture, "utf8")).trim().split("\n"), ["-R", await realpath(file)]);
    await by("settings-file-unreadable-retry").click();
    await by("settings-file-unreadable-still").waitFor();
    assert.equal(await readFile(file, "utf8"), malformed);
    await check("Show file targets the broken input and an unsuccessful Retry preserves it and the warning");
    await by("settings-essentials-open").click();
    await by("settings-essentials").waitFor();
    await by("settings-essentials-notifications").waitFor();
    await by("settings-essentials-link-dataStorage").click();
    await by("settings-data-folder-path").waitFor();
    await by("settings-data-base-dir-browse").click();
    await waitFor(async () => await by("settings-data-base-dir-input").inputValue() === target, "native picker result");
    assert.equal(await by("settings-data-base-dir-input").inputValue(), target);
    await by("settings-data-base-dir-save").click();
    await page.locator('[data-testid="settings-data-base-dir-status"][data-state="error"]').waitFor();
    assert.deepEqual(await readdir(target), []);
    assert.equal(await by("settings-data-base-dir-input").inputValue(), target);
    assert.equal(await readFile(file, "utf8"), malformed);
    await check("Essentials reaches Data storage and the Host refuses the move before copying anything");
    await shot("move-refused");
    await by("settings-section-nav-privacy").click();
    const proxy = page.getByPlaceholder(/localhost,127\.0\.0\.1/);
    await proxy.waitFor();
    assert.notEqual(await proxy.inputValue(), "repaired.invalid");
    await replaceTestSettings(file, JSON.stringify({ ...settings, httpProxyNoProxy: "repaired.invalid" }));
    const start = Date.now();
    await by("settings-file-unreadable-retry").click();
    await warning.waitFor({ state: "detached" });
    await waitFor(async () => (await proxy.inputValue()) === "repaired.invalid", "in-place control refresh");
    assert.equal(JSON.parse(await readFile(file, "utf8")).terminalFontFamily, settings.terminalFontFamily);
    await check("Successful Retry removes the warning and updates the open Privacy control without reopening Settings", { retryMs: Date.now() - start });
    await shot("repaired");
  },
});
