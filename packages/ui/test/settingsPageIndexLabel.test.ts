import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import { headingLabel } from "../src/settings/SettingsPageIndex.js";

test("the On this page index leaves a heading's item count out of its label", () => {
  const { document } = new JSDOM(
    '<h3 id="counted">Installed<span data-settings-page-index-ignore="">0</span></h3>' +
      '<h3 id="plain">Extension   allowlist</h3>',
  ).window;
  assert.equal(headingLabel(document.getElementById("counted") as HTMLElement), "Installed");
  assert.equal(headingLabel(document.getElementById("plain") as HTMLElement), "Extension allowlist");
  // The rendered heading itself keeps its count.
  assert.equal(document.getElementById("counted")?.textContent, "Installed0");
});

test("Model library and SettingsGroupCard internal h3s never spawn phantom sidebar sub-sections", async () => {
  const pageIndexSource = await readFile(new URL("../src/settings/SettingsPageIndex.tsx", import.meta.url), "utf8");
  assert.match(pageIndexSource, /\[data-slot="settings-group"\]/u);
  assert.match(pageIndexSource, /scroller\.scrollTop > 0/u);

  const settingsPageSource = await readFile(new URL("../src/SettingsPage.tsx", import.meta.url), "utf8");
  assert.match(settingsPageSource, /isActive && !isModelSection\(id\)/u);

  const modelLibrarySource = await readFile(
    new URL("../src/settings/model-library/ModelLibrarySection.tsx", import.meta.url),
    "utf8",
  );
  assert.match(modelLibrarySource, /data-testid="model-library-section"\s+data-settings-page-index-skip=""/u);
});
