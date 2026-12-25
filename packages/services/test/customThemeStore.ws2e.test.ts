// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/services/test/customThemeStore.ws2e.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createCustomThemeStore,
  detectRasterImageMime,
} from "@orvlet/services/theme/customThemeStore";

const VALID_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

test("publishes, updates, lists, resolves local PNG backgrounds, and supports atomic rollback", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-themes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bgPath = join(dir, "backdrop.png");
  await writeFile(bgPath, VALID_PNG);

  const store = createCustomThemeStore({ themesDir: join(dir, "themes") });
  assert.equal(detectRasterImageMime(VALID_PNG), "image/png");
  assert.equal(detectRasterImageMime(Buffer.from("<svg></svg>", "utf8")), null);

  const first = await store.publishTheme("nord-night", {
    name: "Nord Night",
    dark: { background: "#1b2230", foreground: "#dceef2" },
    css: `:root { --radius: 0.75rem; background-image: var(--theme-background-image); }`,
    backgroundImagePath: bgPath,
  });
  assert.equal(first.id, "nord-night");
  assert.ok(first.resolvedBackgroundDataUrl?.startsWith("data:image/png;base64,"));
  assert.equal(first.contrastWarnings.length, 0);

  const listed = await store.listPublishedThemes();
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.id, "nord-night");
  assert.equal(listed[0]?.hasCss, true);
  assert.equal(listed[0]?.hasBackgroundImage, true);

  // Update and revert restores the previous version cleanly
  const updated = await store.publishTheme("nord-night", {
    name: "Nord Night V2",
    dark: { background: "#555555", foreground: "#666666" },
  });
  assert.ok(updated.contrastWarnings.length > 0);
  await updated.revert();
  const afterRevert = await store.readTheme("nord-night");
  assert.equal(afterRevert?.theme.name, "Nord Night");

  // Publish brand new theme and revert removes it cleanly
  const transient = await store.publishTheme("temp-theme", {
    name: "Temp",
    css: `:root { --radius: 0.5rem; }`,
  });
  await transient.revert();
  assert.equal(await store.readTheme("temp-theme"), null);
});

test("refuses symlinked theme files, symlinked background images, fake SVG backgrounds, and reserved built-in ids", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-themes-sec-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const themesDir = join(dir, "themes");
  const store = createCustomThemeStore({ themesDir });

  // Reserved id cannot be overwritten
  await assert.rejects(
    () => store.publishTheme("clean", { name: "Hijack", css: ":root{}" }),
    /Invalid published theme id/u,
  );

  // SVG disguised as .png is rejected by magic-byte check
  const fakePng = join(dir, "fake.png");
  await writeFile(fakePng, "<svg onload=alert(1)></svg>", "utf8");
  await assert.rejects(
    () =>
      store.publishTheme("bad-img", {
        name: "Bad Img",
        backgroundImagePath: fakePng,
      }),
    /PNG, JPEG, WebP, or GIF/u,
  );

  // Symlinked background image is refused via O_NOFOLLOW
  const realPng = join(dir, "real.png");
  const linkPng = join(dir, "link.png");
  await writeFile(realPng, VALID_PNG);
  await symlink(realPng, linkPng);
  await assert.rejects(
    () =>
      store.publishTheme("sym-bg", {
        name: "Symlink BG",
        backgroundImagePath: linkPng,
      }),
    /symbolic link/u,
  );

  // Symlinked theme file in themesDir is refused on read
  await store.publishTheme("legit", { name: "Legit", css: ":root{}" });
  const linkTheme = join(themesDir, "evil-link.json");
  await symlink(join(themesDir, "legit.json"), linkTheme);
  await assert.rejects(() => store.readTheme("evil-link"), /symbolic link/u);
});

test("listing examines only 32 eligible files, including malformed files", async (t) => {
  const themesDir = await mkdtemp(join(tmpdir(), "orvlet-theme-count-"));
  t.after(() => rm(themesDir, { recursive: true, force: true }));
  for (let i = 0; i < 36; i += 1) {
    const id = `theme-${String(i).padStart(2, "0")}`;
    await writeFile(join(themesDir, `${id}.json`), i === 0 ? "malformed" : JSON.stringify({ name: id, css: ":root{}" }));
  }
  const store = createCustomThemeStore({ themesDir });
  const summaries = await store.listPublishedThemes();
  assert.equal(summaries.length, 31);
  assert.equal(summaries.at(-1)?.id, "theme-31");
});

test("listing counts raw JSON bytes, including malformed payloads, against the aggregate publish quota", async (t) => {
  const themesDir = await mkdtemp(join(tmpdir(), "orvlet-theme-bytes-"));
  t.after(() => rm(themesDir, { recursive: true, force: true }));
  const bytes = 128 * 1024;
  for (let i = 0; i < 17; i += 1) {
    const id = `theme-${String(i).padStart(2, "0")}`;
    const json = i === 0 ? "malformed" : JSON.stringify({ name: id, css: ":root{}" });
    await writeFile(join(themesDir, `${id}.json`), json.padEnd(bytes, " "));
  }
  const store = createCustomThemeStore({ themesDir });
  const summaries = await store.listPublishedThemes();
  assert.equal(summaries.length, 15);
  assert.equal(summaries.at(-1)?.id, "theme-15");
  assert.equal((await store.readTheme("theme-16"))?.id, "theme-16");
});
