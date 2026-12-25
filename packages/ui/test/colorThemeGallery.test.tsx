import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ColorThemeId } from "@orvlet/shared/color-themes";
import { ColorThemeGallery } from "../src/settings/ColorThemeGallery.js";
import { testDom } from "./domGlobals.js";

test("the gallery draws isolated workspace samples and filters without writing settings", async () => {
  const { document, MouseEvent, KeyboardEvent, HTMLInputElement, Event } = testDom.window;
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  const picks: ColorThemeId[] = [];
  const find = (id: string) => container.querySelector<HTMLButtonElement>(`[data-testid='settings-theme-swatch-${id}']`)!;
  const key = async (button: HTMLButtonElement, value: string) => {
    await act(async () => button.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true })));
  };
  try {
    await act(async () => root.render(
      <ColorThemeGallery selectedTheme="clean" appearance="light" onSelect={(id) => picks.push(id)}
        overrideMessage="The current appearance slot currently applies Paper." />,
    ));
    const initial = find("clean");
    const miniature = () => find("clean").querySelector<HTMLElement>("[data-testid='theme-workspace-miniature']")!;
    const styleLight = miniature().style.getPropertyValue("--color-background");
    assert.ok(styleLight);
    assert.match(miniature().textContent ?? "", /Orvlet.*Workspace.*notes\.ts.*const.*saveNote.*New task|Orvlet.*Workspace.*New task.*const.*saveNote/u);
    assert.equal(initial.getAttribute("aria-pressed"), "true");
    assert.match(initial.className, /border-brand/u);
    assert.match(container.textContent ?? "", /slot currently applies Paper/u);

    for (const appearance of ["dim", "dark", "light"]) {
      const tab = [...container.querySelectorAll<HTMLButtonElement>("[role='tab']")]
        .find((button) => button.textContent === appearance)!;
      await act(async () => tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
      assert.equal(miniature().getAttribute("data-theme-appearance"), appearance);
      assert.equal(miniature().style.getPropertyValue("--color-background") === styleLight, appearance === "light");
    }
    assert.deepEqual(picks, []);

    await act(async () => find("clean").focus());
    await key(find("clean"), "ArrowRight");
    assert.equal(document.activeElement, find("odyssey"));
    await key(find("odyssey"), "ArrowLeft");
    assert.equal(document.activeElement, find("clean"));
    // Model two rows in JSDOM, which does not lay out the CSS grid.
    const cards = [...container.querySelectorAll<HTMLButtonElement>("[data-testid^='settings-theme-swatch-']")];
    cards.forEach((button, index) => {
      Object.defineProperties(button, { offsetTop: { value: Math.floor(index / 2) }, offsetLeft: { value: index % 2 } });
    });
    await key(find("clean"), "ArrowDown");
    assert.equal(document.activeElement, find("default"));
    await key(find("default"), "ArrowUp");
    assert.equal(document.activeElement, find("clean"));
    assert.deepEqual(picks, [], "arrow focus does not apply a theme");

    const seasonal = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Seasonal")!;
    await act(async () => seasonal.click());
    assert.equal(find("clean"), null);
    assert.ok(find("spring"));
    const search = container.querySelector<HTMLInputElement>("[aria-label='Search themes']")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "lunar");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.equal(container.querySelectorAll("[data-testid^='settings-theme-swatch-']").length, 1);
    assert.equal(find("lunar-new-year").tabIndex, 0);
    await act(async () => find("lunar-new-year").click());
    assert.deepEqual(picks, ["lunar-new-year"]);
  } finally {
    await act(async () => root.unmount());
  }
});
