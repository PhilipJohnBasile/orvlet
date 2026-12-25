// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/openVsxThemeSearch1612.test.tsx
// Row 1612 Open VSX panel (specs/cross-editor-compatibility.md, "Open VSX color themes"): showing
// it calls nothing; Search is one explicit call; Get themes is one explicit call; Review in editor
// hands the translated theme (with the registry license as provenance) to the theme draft and
// applies nothing itself.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { CrossEditorThemeTranslation } from "@orvlet/shared/cross-editor-translation";
import type { OpenVsxThemePackage } from "@orvlet/shared/open-vsx";
import { OpenVsxThemeSearch } from "../src/settings/OpenVsxThemeSearch.js";
import { testDom } from "./domGlobals.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

const PACKAGE: OpenVsxThemePackage = {
  detail: {
    namespace: "fixture-ns",
    name: "lagoon-theme",
    version: "1.2.3",
    displayName: "Lagoon",
    license: "MIT",
    deprecated: false,
    verified: true,
    categories: ["Themes"],
    downloadable: true,
  },
  themes: [
    {
      label: "Fixture Lagoon",
      uiTheme: "vs-dark",
      fileLabel: "lagoon.json",
      text: JSON.stringify({ name: "Fixture Lagoon", colors: { "editor.background": "#0b1d26", "editor.foreground": "#d7e9f0" } }),
    },
  ],
  skipped: [{ label: "Old format", reason: "Only JSON color-theme files are read (TextMate .tmTheme is not supported)." }],
  notRead: ["extension code"],
};

test("Open VSX panel: nothing on mount, explicit search and get, translated theme handed over for review", async () => {
  const doc = testDom.window.document;
  const container = doc.getElementById("root")!;
  const root = createRoot(container);
  const calls: string[] = [];
  const translated: CrossEditorThemeTranslation[] = [];
  const input = (testId: string) => doc.querySelector<HTMLInputElement>(`[data-testid='${testId}']`)!;
  const button = (testId: string) => doc.querySelector<HTMLButtonElement>(`[data-testid='${testId}']`)!;
  try {
    await act(async () =>
      root.render(
        <OpenVsxThemeSearch
          service={{
            searchOpenVsxThemes: async (request) => {
              calls.push(`search:${request.query}`);
              return {
                listings: [{ namespace: "fixture-ns", name: "lagoon-theme", version: "1.2.3", displayName: "Lagoon", deprecated: false, verified: true }],
                skipped: 0,
                totalSize: 1,
                offset: 0,
              };
            },
            fetchOpenVsxThemePackage: async (request) => {
              calls.push(`get:${request.namespace}.${request.name}`);
              return PACKAGE;
            },
          }}
          onTranslated={(translation) => translated.push(translation)}
        />,
      ),
    );
    await act(async () => pause());
    assert.deepEqual(calls, [], "showing the panel contacts nothing");
    assert.match(container.textContent ?? "", /extension code is never extracted or run/u);

    await act(async () => {
      const field = input("open-vsx-search-input");
      const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(field, "lagoon");
      field.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await act(async () => button("open-vsx-search-submit").click());
    await act(async () => pause());
    assert.deepEqual(calls, ["search:lagoon"]);
    assert.match(doc.querySelector("[data-testid='open-vsx-results']")?.textContent ?? "", /Publisher verified by Open VSX/u);

    await act(async () => button("open-vsx-get").click());
    await act(async () => pause());
    assert.deepEqual(calls, ["search:lagoon", "get:fixture-ns.lagoon-theme"]);
    const pkgText = doc.querySelector("[data-testid='open-vsx-package']")?.textContent ?? "";
    assert.match(pkgText, /License: MIT/u);
    assert.match(pkgText, /Not read from this package: extension code/u);
    assert.match(pkgText, /Not read — Old format/u);
    assert.equal(translated.length, 0, "getting a package hands nothing to the editor");

    await act(async () => button("open-vsx-translate").click());
    assert.equal(translated.length, 1);
    assert.equal(translated[0]!.theme?.name, "Fixture Lagoon");
    assert.equal(translated[0]!.report.appearance, "dark", "the manifest uiTheme supplies the appearance");
    assert.equal(translated[0]!.report.provenance.license, "MIT");
    assert.equal(translated[0]!.report.provenance.publisher, "fixture-ns");
    assert.match(translated[0]!.report.provenance.fileLabel ?? "", /Open VSX fixture-ns\.lagoon-theme 1\.2\.3/u);
    assert.deepEqual(calls.length, 2, "reviewing makes no further call");
  } finally {
    await act(async () => root.unmount());
  }
});

test("Open VSX panel without a Host service says so and offers no search", async () => {
  const doc = testDom.window.document;
  const container = doc.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<OpenVsxThemeSearch service={null} onTranslated={() => {}} />));
    assert.ok(doc.querySelector("[data-testid='open-vsx-unavailable']"));
    assert.equal(doc.querySelector("[data-testid='open-vsx-search-input']"), null);
  } finally {
    await act(async () => root.unmount());
  }
});
