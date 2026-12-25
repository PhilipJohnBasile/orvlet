// Run with: pnpm exec tsx --test tests/dock-icon.test.ts
// specs/dock-icon-customization.md: recoloring the mark, applying a style to a fake Dock, storing a
// custom image, and the settings schema. Electron's nativeImage is replaced by a small stand-in.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { NativeImage } from "electron";
import { DOCK_ICON_PALETTES, recolorDockIconBitmap } from "../packages/shared/src/dock-icon.ts";
import { appSettingsPatchSchema, appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import {
  applyDockIconStyle,
  customDockIconPath,
  storeCustomDockIcon,
} from "../packages/desktop/src/main/desktopDockIcon.ts";

function bgra(...pixels: Array<[number, number, number, number]>): Uint8Array {
  const out = new Uint8Array(pixels.length * 4);
  pixels.forEach(([r, g, b, a], index) => out.set([b, g, r, a], index * 4));
  return out;
}

test("tile and mark pixels take the palette colors; transparency and alpha are kept", () => {
  const source = bgra([0x0c, 0x0d, 0x10, 255], [0xf5, 0xf6, 0xf8, 255], [0, 0, 0, 0], [0x80, 0x81, 0x84, 255]);
  const out = recolorDockIconBitmap(source, DOCK_ICON_PALETTES.blue);
  assert.deepEqual(Array.from(out.slice(0, 4)), [0xd6, 0x63, 0x0a, 255]);
  assert.deepEqual(Array.from(out.slice(4, 8)), [0xff, 0xff, 0xff, 255]);
  assert.deepEqual(Array.from(out.slice(8, 12)), [0, 0, 0, 0]);
  const mid = out.slice(12, 16);
  assert.ok(mid[2]! > 0x0a && mid[2]! < 0xff, "an edge pixel lies between tile and mark");
  const light = recolorDockIconBitmap(bgra([0x06, 0x07, 0x08, 128]), DOCK_ICON_PALETTES.light);
  assert.equal(light[3], 128);
  assert.ok(Math.abs(light[2]! - Math.round(0xf5 * (128 / 255))) <= 1, "premultiplied output");
});

interface FakeImage {
  tag: string;
  empty: boolean;
  size: { width: number; height: number };
}

function fakeImage(tag: string, options: Partial<FakeImage> = {}): NativeImage {
  const image: FakeImage = { tag, empty: false, size: { width: 2, height: 1 }, ...options };
  return {
    tag: image.tag,
    isEmpty: () => image.empty,
    getSize: () => image.size,
    toBitmap: () => Buffer.from(bgra([0x0c, 0x0d, 0x10, 255], [0xf5, 0xf6, 0xf8, 255])),
    resize: (target: { width?: number; height?: number }) =>
      fakeImage(`${tag}:resized`, { size: { width: target.width ?? 0, height: target.height ?? 0 } }),
    toPNG: () => Buffer.from(`PNG:${tag}:${image.size.width}x${image.size.height}`),
  } as unknown as NativeImage;
}

function fakeElectron() {
  const set: string[] = [];
  const bitmaps: Buffer[] = [];
  return {
    set,
    bitmaps,
    electron: {
      dock: { setIcon: (image: NativeImage | string) => set.push((image as unknown as { tag: string }).tag) },
      createFromPath: (path: string) => fakeImage(`path:${path}`),
      createFromBitmap: (buffer: Buffer) => {
        bitmaps.push(buffer);
        return fakeImage("bitmap");
      },
      createFromBuffer: (buffer: Buffer) =>
        buffer.toString().startsWith("not-an-image") ? fakeImage("bad", { empty: true }) : fakeImage("buffer", { size: { width: 2048, height: 1024 } }),
    },
  };
}

test("styles apply to the Dock: default, recolored, custom and its fallback, no Dock", async () => {
  const userDataDir = await mkdtemp(join(tmpdir(), "orvlet-dock-"));
  const base = { bundledIconPath: "/b/icon.png", userDataDir };
  let fake = fakeElectron();
  assert.equal(await applyDockIconStyle({ ...base, style: "default", electron: fake.electron }), "default");
  assert.deepEqual(fake.set, ["path:/b/icon.png"]);

  fake = fakeElectron();
  assert.equal(await applyDockIconStyle({ ...base, style: "green", electron: fake.electron }), "applied");
  assert.deepEqual(fake.set, ["bitmap"]);
  const [tileB, tileG, tileR] = fake.bitmaps[0]!;
  assert.deepEqual([tileR, tileG, tileB], [...DOCK_ICON_PALETTES.green.tile]);

  fake = fakeElectron();
  assert.equal(await applyDockIconStyle({ ...base, style: "custom", electron: fake.electron }), "default");
  assert.deepEqual(fake.set, ["path:/b/icon.png"]);

  fake = fakeElectron();
  assert.equal(await applyDockIconStyle({ ...base, style: "sparkly", electron: fake.electron }), "default");

  const noDock = fakeElectron();
  assert.equal(
    await applyDockIconStyle({ ...base, style: "blue", electron: { ...noDock.electron, dock: undefined } }),
    "unavailable",
  );
  await rm(userDataDir, { recursive: true, force: true });
});

test("custom images are validated, scaled and stored privately, then used", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-dock-custom-"));
  const userDataDir = join(dir, "data");
  const fake = fakeElectron();
  const missing = await storeCustomDockIcon({ sourcePath: join(dir, "none.png"), userDataDir, electron: fake.electron });
  assert.equal(missing.ok, false);

  const bad = join(dir, "bad.png");
  await writeFile(bad, "not-an-image");
  assert.deepEqual(await storeCustomDockIcon({ sourcePath: bad, userDataDir, electron: fake.electron }), {
    ok: false,
    problem: "The file is not an image Orvlet can read (PNG, JPEG or ICNS).",
  });

  const huge = join(dir, "huge.png");
  await writeFile(huge, Buffer.alloc(10 * 1024 * 1024 + 1));
  assert.equal((await storeCustomDockIcon({ sourcePath: huge, userDataDir, electron: fake.electron })).ok, false);

  const good = join(dir, "good.png");
  await writeFile(good, "image bytes");
  assert.deepEqual(await storeCustomDockIcon({ sourcePath: good, userDataDir, electron: fake.electron }), { ok: true });
  const stored = customDockIconPath(userDataDir);
  assert.equal(await readFile(stored, "utf8"), "PNG:buffer:resized:1024x0");
  assert.equal((await stat(stored)).mode & 0o777, 0o600);

  const applied = fakeElectron();
  assert.equal(
    await applyDockIconStyle({ style: "custom", bundledIconPath: "/b/icon.png", userDataDir, electron: applied.electron }),
    "applied",
  );
  assert.deepEqual(applied.set, ["buffer"]);
  await rm(dir, { recursive: true, force: true });
});

test("settings: a known style is kept, an unknown one is dropped", () => {
  assert.equal(appSettingsSchema.parse({ dockIcon: "purple" }).dockIcon, "purple");
  assert.equal(appSettingsSchema.parse({ dockIcon: "sparkly" }).dockIcon, undefined);
  assert.equal(appSettingsPatchSchema.safeParse({ dockIcon: "sparkly" }).success, false);
  assert.equal(appSettingsPatchSchema.parse({ dockIcon: "custom" }).dockIcon, "custom");
});
