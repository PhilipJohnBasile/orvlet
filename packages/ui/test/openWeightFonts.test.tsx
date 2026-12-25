import "./domGlobals.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import React, { act, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import {
  appearancePreferencesSchema,
  codeFontStack,
  CODE_FONTS,
  INTERFACE_FONTS,
  normalizeAppearancePreferences,
  resolveAppearance,
} from "@orvlet/shared/appearance-preferences";
import {
  FONT_FILE_MAX_BYTES,
  OPEN_WEIGHT_FONTS,
  fontFamily,
  fontLibraryIdSchema,
  fontSpecimenFamily,
  type FontLibraryEntry,
  type LocalFontLibrary,
} from "@orvlet/shared/open-weight-fonts";
import type { IPlatformService } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { FontLibraryProjection, importLocalFont } from "../src/lib/localFonts.js";
import { applyAppearancePreferences } from "../src/lib/appearancePreferences.js";
import { OpenWeightFontGallery } from "../src/settings/OpenWeightFontGallery.js";
import { appearanceFontOptions } from "../src/settings/appearanceFontOptions.js";
import { appearanceTerminalFontFamily } from "../src/terminal/appearanceTerminalFont.js";

const localId = `local-${"a".repeat(64)}` as const;
const commitMono = { id: "commit-mono", name: "Commit Mono", weight: "400" } as const;

function libraryMock(overrides: Partial<LocalFontLibrary> = {}): LocalFontLibrary {
  return {
    list: async () => [],
    read: async () => null,
    install: async () => {},
    pickImport: async () => null,
    finishImport: async () => {},
    remove: async () => {},
    showFolder: async () => {},
    reveal: async () => {},
    onChange: () => () => {},
    ...overrides,
  };
}

test("defaults, previously stored IDs, and generated local IDs validate and produce safe stacks", () => {
  const defaults = normalizeAppearancePreferences(null);
  assert.equal(defaults.interfaceFont, "system");
  assert.equal(defaults.codeFont, "system");
  for (const id of ["menlo", "courier", "jetbrains-mono", "fira-code", "cascadia-code"]) {
    assert.equal(normalizeAppearancePreferences({ codeFont: id, terminalFont: id }).codeFont, id);
  }
  for (const id of ["rounded", "serif", "helvetica", "avenir"]) {
    assert.equal(normalizeAppearancePreferences({ interfaceFont: id }).interfaceFont, id);
  }
  assert.match(codeFontStack("cascadia-code")!, /"Cascadia Code", "Cascadia Mono"/);
  const selected = normalizeAppearancePreferences({
    interfaceFont: localId,
    codeFont: "space-mono",
    terminalFont: "fira-code",
  });
  assert.equal(appearancePreferencesSchema.safeParse(selected).success, true);
  assert.equal(
    normalizeAppearancePreferences({ codeFont: 'local-";url(example)' }).codeFont,
    "system",
  );
  const resolved = resolveAppearance(selected, {
    prefersMoreContrast: false,
    prefersReducedMotion: false,
  });
  assert.match(resolved.fontSans!, new RegExp(fontFamily(localId)));
  assert.match(resolved.fontMono!, /Orvlet Font space-mono/);
  const root = document.createElement("div");
  applyAppearancePreferences(selected, root);
  applyAppearancePreferences({ ...selected, codeLigatures: false }, root);
  assert.equal(root.getAttribute("data-code-ligatures"), "off");
  applyAppearancePreferences(selected, root);
  assert.equal(root.hasAttribute("data-code-ligatures"), false);
  assert.equal(root.style.getPropertyValue("--font-mono"), resolved.fontMono);
  assert.match(appearanceTerminalFontFamily(root)!, /Orvlet Font fira-code/);
  root.style.removeProperty("--font-terminal");
  assert.match(appearanceTerminalFontFamily(root)!, /Orvlet Font space-mono/);
  assert.equal(appearanceTerminalFontFamily(root, { family: "Menlo", custom: true }), "Menlo");
  root.style.setProperty("--font-mono", codeFontStack(localId)!);
  assert.doesNotMatch(appearanceTerminalFontFamily(root)!, /Orvlet Font/);
});

test("each catalog entry belongs to the correct selector and has a real offline WOFF2 face or specimen", async () => {
  const css = await readFile(new URL("../src/open-weight-fonts.css", import.meta.url), "utf8");
  assert.equal(new Set(OPEN_WEIGHT_FONTS.map(({ id }) => id)).size, OPEN_WEIGHT_FONTS.length);
  for (const font of OPEN_WEIGHT_FONTS) {
    const options: readonly string[] =
      font.category === "Interface sans" ? INTERFACE_FONTS : CODE_FONTS;
    assert.ok(options.includes(font.id), font.name);
    assert.equal(fontLibraryIdSchema.safeParse(font.id).success, !font.bundled, font.name);
    const family = font.bundled ? fontFamily(font.id) : fontSpecimenFamily(font.id);
    const sources = [
      ...css.matchAll(new RegExp(`font-family: "${family}";\\s+src: url\\("([^"]+)"\\)`, "g")),
    ];
    assert.ok(sources.length > 0, font.name);
    for (const [, source] of sources) {
      const bytes = await readFile(new URL(source, new URL("../src/", import.meta.url)));
      assert.equal(bytes.toString("ascii", 0, 4), "wOF2");
      assert.ok(bytes.length < FONT_FILE_MAX_BYTES);
    }
  }
});

test("projection discards a slow read after removal and recognizes installed choices", async () => {
  const faces = new Set<FontFace>();
  const projection = new FontLibraryProjection(
    () => faces,
    () => {},
    async () => ({}) as FontFace,
  );
  const local = { id: localId, name: "Local Mono", weight: "400" };
  let entries: FontLibraryEntry[] = [local];
  let started!: () => void;
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  let finishRead!: (value: string) => void;
  const library = libraryMock({
    list: async () => entries,
    read: () => {
      started();
      return new Promise((resolve) => {
        finishRead = resolve;
      });
    },
  });
  const staleLoad = projection.reconcile(library);
  await reading;
  entries = [];
  await projection.reconcile(library);
  finishRead("YQ==");
  await staleLoad;
  assert.deepEqual(projection.getSnapshot(), []);
  assert.equal(faces.size, 0);

  await projection.reconcile(libraryMock({ list: async () => [local], read: async () => "YQ==" }));
  const installedOptions = appearanceFontOptions(
    CODE_FONTS,
    localId,
    projection.getSnapshot(),
    (id) => id,
  );
  assert.deepEqual(
    installedOptions.find(({ id }) => id === localId),
    { id: localId, label: "Local Mono" },
  );
  await projection.reconcile(libraryMock());
  assert.deepEqual(appearanceFontOptions(CODE_FONTS, localId, [], (id) => id).at(-1), {
    id: localId,
    label: "Imported font (unavailable)",
    disabled: true,
  });
});

test("gallery drives explicit install, use, import, remove, and Finder actions", async (t) => {
  const previousFontFace = globalThis.FontFace;
  let valid = true;
  globalThis.FontFace = class {
    load() {
      if (!valid) throw new Error("Rejected");
      return Promise.resolve(this);
    }
  } as unknown as typeof FontFace;
  t.after(() => {
    globalThis.FontFace = previousFontFace;
  });
  const rootElement = document.createElement("div");
  document.body.append(rootElement);
  const root = createRoot(rootElement);
  t.after(async () => {
    await act(async () => root.unmount());
    rootElement.remove();
  });
  const calls: string[] = [];
  const imported = { id: localId, name: "Local Mono", weight: "400" };
  let entries: FontLibraryEntry[] = [];
  let onChange = () => {};
  const fontSet = new Set<FontFace>();
  const projection = new FontLibraryProjection(
    () => fontSet,
    () => {},
  );
  const library = libraryMock({
    list: async () => entries,
    read: async () => "YQ==",
    onChange: (handler) => {
      onChange = handler;
      return () => {};
    },
    install: async (id) => {
      calls.push(`install:${id}`);
      entries = [commitMono];
      onChange();
    },
    pickImport: async () => ({ token: "picked", data: "YQ==" }),
    finishImport: async (token, accept) => {
      calls.push(`finish:${token}:${accept}`);
      if (accept) {
        entries = [...entries, imported];
        onChange();
      }
    },
    remove: async (id) => {
      calls.push(`remove:${id}`);
      entries = entries.filter((entry) => entry.id !== id);
      onChange();
    },
    showFolder: async () => {
      calls.push("folder");
    },
    reveal: async (id) => {
      calls.push(`reveal:${id}`);
    },
  });
  const disconnect = projection.connect(library, (error) => {
    throw error;
  });
  t.after(disconnect);
  function Gallery() {
    const faces = useSyncExternalStore(projection.subscribe, projection.getSnapshot);
    return (
      <OpenWeightFontGallery
        localFaces={faces}
        preferences={normalizeAppearancePreferences({})}
        select={(field, id) => calls.push(`${field}:${id}`)}
      />
    );
  }
  await act(async () =>
    root.render(
      <PlatformProvider platform={{ localFonts: library } as IPlatformService}>
        <Gallery />
      </PlatformProvider>,
    ),
  );
  assert.match(rootElement.textContent!, /Space MonoSpace mono · BundledOFL-1.1/);
  assert.match(rootElement.textContent!, /Commit MonoCoding mono · AvailableOFL-1.1/);
  assert.match(rootElement.innerHTML, /Orvlet Specimen commit-mono/);
  assert.deepEqual(calls, []);
  const click = (label: string) =>
    act(async () => {
      const button = [...rootElement.querySelectorAll("button")].find(
        (item) => (item.getAttribute("aria-label") ?? item.textContent) === label,
      );
      assert.ok(button, label);
      button.click();
    });
  await click("Install Commit Mono");
  assert.match(rootElement.textContent!, /Commit MonoCoding mono · InstalledOFL-1.1/);
  await click("Use for code: Commit Mono");
  await click("Import font file…");
  await click("Use for interface: Local Mono");
  await click("Show Local Mono in Finder");
  await click("Remove Commit Mono");
  assert.match(rootElement.textContent!, /Commit MonoCoding mono · AvailableOFL-1.1/);
  await click("Show fonts folder");
  valid = false;
  await click("Import font file…");
  assert.match(rootElement.querySelector('[role="alert"]')!.textContent!, /could not be imported/);
  await importLocalFont(libraryMock()); // cancelling does not finish or stage a font
  assert.deepEqual(calls, [
    "install:commit-mono",
    "codeFont:commit-mono",
    "finish:picked:true",
    `interfaceFont:${localId}`,
    `reveal:${localId}`,
    "remove:commit-mono",
    "folder",
    "finish:picked:false",
  ]);
});
