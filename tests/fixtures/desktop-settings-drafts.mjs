// The file, drafts and preference changes belong only to a throwaway profile.
import { mkdir } from "node:fs/promises";
import { assert, join, readFile, runRealApp, waitFor, writeFile } from "./trd-real-app-common.mjs";
import { replaceTestSettings } from "./desktop-settings-corruption.mjs";

await runRealApp({
  name: "desktop-settings-drafts",
  scope: "Retry on an open Privacy page after a failed text save in a disposable source Electron profile",
  settings: { httpProxyNoProxy: "initial.invalid" },
  run: async ({ app, page, fixture, check, shot, directory }) => {
    const by = (id) => page.getByTestId(id);
    page.setDefaultTimeout(12000);
    const file = join(fixture.home, ".orvlet/v2/setting.json");
    await by("v4-composer-input").waitFor({ timeout: 40_000 });
    const shim = join(directory, "bin");
    const capture = join(directory, "reveal-request");
    await mkdir(shim);
    await writeFile(join(shim, "open"), '#!/bin/sh\nprintf "%s" "$1" > "$ORVLET_TEST_OPEN_ARGS"\n', { mode: 0o755 });
    await app.evaluate((_, { shim, capture }) => {
      process.env.PATH = shim + ":" + process.env.PATH;
      process.env.ORVLET_TEST_OPEN_ARGS = capture;
    }, { shim, capture });
    const malformed = '{"incomplete": ';
    const saved = JSON.parse(await replaceTestSettings(file, malformed));
    await by("task-settings-button").click();
    const banner = by("settings-file-unreadable-banner");
    await banner.waitFor({ timeout: 20_000 });
    await by("settings-section-nav-privacy").click();
    const draft = page.getByPlaceholder(/localhost,127\.0\.0\.1/);
    await draft.waitFor();
    await draft.fill("draft.invalid");
    await draft.press("Enter");
    await draft.locator("xpath=../..").locator('p[role="alert"]').waitFor();
    assert.equal(await readFile(file, "utf8"), malformed);
    await check("Attempt to save a no-proxy list leaves the malformed file intact");
    await shot("before");
    const recovered = { ...saved, httpProxyNoProxy: "recovered.invalid" };
    await replaceTestSettings(file, JSON.stringify(recovered));
    await by("settings-file-unreadable-show").click();
    await waitFor(async () => (await readFile(capture, "utf8").catch(() => "")) === "-R", "Reveal action");
    assert.equal(await page.evaluate(() => {
      const active = document.activeElement;
      const id = active?.getAttribute("data-testid");
      active?.blur();
      return id;
    }), "settings-file-unreadable-show");
    assert.equal(await draft.inputValue(), "draft.invalid");
    assert.equal(JSON.parse(await readFile(file, "utf8")).httpProxyNoProxy, "recovered.invalid");
    await check("Show file neither saves the rejected draft nor changes its text");
    await by("settings-file-unreadable-retry").click();
    await banner.waitFor({ state: "detached" });
    await page.waitForTimeout(350);
    assert.equal(await draft.inputValue(), "draft.invalid");
    assert.equal(JSON.parse(await readFile(file, "utf8")).httpProxyNoProxy, "recovered.invalid");
    await check("Retry keeps the rejected draft and leaves the repaired file unchanged");
    await shot("after");
    await draft.press("Escape");
    await waitFor(async () => await draft.inputValue() === "recovered.invalid", "Escape restores the repaired value", 3_000);
    assert.equal(await draft.inputValue(), "recovered.invalid");
    assert.equal(JSON.parse(await readFile(file, "utf8")).httpProxyNoProxy, "recovered.invalid");
    await check("Escape restores the recovered value without overwriting it");
  },
});
