// Page helpers shared by the real-app voice fixtures: reaching the composer's live voice control.
// Live voice sits in the composer's Options panel while no voice session runs, and returns to the
// primary row while one runs (specs/composer-controls.md, "Control grouping").

/** Opens the composer's Options panel unless it is already open. */
export async function openComposerOptions(page) {
  const panel = page.getByTestId("v4-composer-options-panel").first();
  if (await panel.isVisible().catch(() => false)) return;
  await page.getByTestId("v4-composer-options").first().click();
  await panel.waitFor({ state: "visible", timeout: 15_000 });
}

/** Clicks live voice from the primary row, or from Options, then closes Options again. */
export async function clickComposerVoiceMode(page) {
  const voice = page.getByTestId("v4-composer-voice-mode").first();
  if (await voice.isVisible().catch(() => false)) {
    await voice.click();
    return;
  }
  await openComposerOptions(page);
  await voice.click();
  // Close Options again so the open panel never covers the voice panel above the composer.
  const panel = page.getByTestId("v4-composer-options-panel").first();
  if (await panel.isVisible().catch(() => false)) {
    await page.getByTestId("v4-composer-options").first().click();
    await panel.waitFor({ state: "hidden", timeout: 15_000 });
  }
}
