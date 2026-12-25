#!/usr/bin/env node
// Regenerates every shipped brand image and inline logo from packages/desktop/build/icon-source.svg
// (plus the optional pixel-grid icon-source-small.svg). Contract: specs/orvlet-identity.md ("Brand assets").
//
//   pnpm --filter @orvlet/desktop brand:generate          write everything
//   pnpm --filter @orvlet/desktop brand:generate --check  fail if a text artifact is stale (no browser needed)
//
// Images are rasterized in headless Chromium through the desktop package's playwright-core dependency. It uses
// Playwright's own Chromium when one is installed and otherwise the local Google Chrome channel.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import {
  REPO_ROOT,
  SMALL_SOURCE_MAX_PIXELS,
  WEB_INDEX_PATH,
  readBrandSources,
  renderBrandSvg,
  renderBrandTextArtifacts,
  replaceWebFaviconDataUri,
} from "./brand-assets.mjs";

const execFileAsync = promisify(execFile);
const BUILD = "packages/desktop/build";
const FULL_BLEED_PNG_SIZES = [16, 24, 32, 48, 64, 128, 256, 512, 1024];
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
// Apple icon grid: an 824 px tile centred on a 1024 px canvas, leaving room for the system drop shadow.
const MAC_TILE_FRACTION = 824 / 1024;
// macOS iconset members (file name, pixel size). iconutil turns them into the ICNS, storing 16/32 px as ARGB,
// which Finder decodes reliably; PNG payloads in the small icp4/icp5 slots render as noise on current macOS.
const ICONSET_MEMBERS = [
  ["icon_16x16.png", 16],
  ["icon_16x16@2x.png", 32],
  ["icon_32x32.png", 32],
  ["icon_32x32@2x.png", 64],
  ["icon_128x128.png", 128],
  ["icon_128x128@2x.png", 256],
  ["icon_256x256.png", 256],
  ["icon_256x256@2x.png", 512],
  ["icon_512x512.png", 512],
  ["icon_512x512@2x.png", 1024],
];
// Fallback ICNS element types (PNG payloads) when iconutil is unavailable, e.g. generating on Linux.
const ICNS_PNG_ENTRIES = [
  ["ic11", 32],
  ["ic12", 64],
  ["ic07", 128],
  ["ic13", 256],
  ["ic08", 256],
  ["ic14", 512],
  ["ic09", 512],
  ["ic10", 1024],
];
const DMG_SIZE = { width: 540, height: 380 };
// Centre of the product lockup in the DMG window (points); the Finder item positions live in electron-builder.config.js.
const DMG_LOCKUP_CENTER = { x: 270, y: 97.5 };

const repoPath = (path) => join(REPO_ROOT, path);

async function writeIfChanged(path, content) {
  const target = repoPath(path);
  let current = null;
  try {
    current = await readFile(target);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const next = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  if (current && current.equals(next)) return false;
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, next);
  return true;
}

async function checkTextArtifacts() {
  const artifacts = await renderBrandTextArtifacts();
  const stale = [];
  for (const [path, expected] of artifacts) {
    const current = await readFile(repoPath(path), "utf8").catch(() => null);
    if (current !== expected) stale.push(path);
  }
  const webIndex = await readFile(repoPath(WEB_INDEX_PATH), "utf8");
  const favicon32 = (await readFile(repoPath(`${BUILD}/icons/32x32.png`))).toString("base64");
  if (replaceWebFaviconDataUri(webIndex, favicon32) !== webIndex)
    stale.push(`${WEB_INDEX_PATH} (inline favicon)`);
  if (stale.length > 0) {
    console.error(
      `Stale brand artifacts (run pnpm --filter @orvlet/desktop brand:generate):\n  ${stale.join("\n  ")}`,
    );
    process.exitCode = 1;
    return;
  }
  console.log("Brand text artifacts are current.");
}

function encodeIco(images) {
  const header = Buffer.alloc(6 + images.length * 16);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach(({ size, png }, index) => {
    const entry = 6 + index * 16;
    header.writeUInt8(size >= 256 ? 0 : size, entry);
    header.writeUInt8(size >= 256 ? 0 : size, entry + 1);
    header.writeUInt8(0, entry + 2);
    header.writeUInt8(0, entry + 3);
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(png.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += png.length;
  });
  return Buffer.concat([header, ...images.map(({ png }) => png)]);
}

function encodeIcns(entries) {
  const chunks = entries.map(({ type, png }) => {
    const chunkHeader = Buffer.alloc(8);
    chunkHeader.write(type, 0, "ascii");
    chunkHeader.writeUInt32BE(png.length + 8, 4);
    return Buffer.concat([chunkHeader, png]);
  });
  const header = Buffer.alloc(8);
  header.write("icns", 0, "ascii");
  header.writeUInt32BE(8 + chunks.reduce((total, chunk) => total + chunk.length, 0), 4);
  return Buffer.concat([header, ...chunks]);
}

async function buildIcns(pngsBySize) {
  const workDir = await mkdtemp(join(tmpdir(), "orvlet-iconset-"));
  try {
    const iconset = join(workDir, "icon.iconset");
    await mkdir(iconset);
    for (const [name, size] of ICONSET_MEMBERS)
      await writeFile(join(iconset, name), pngsBySize.get(size));
    const output = join(workDir, "icon.icns");
    await execFileAsync("iconutil", ["-c", "icns", "-o", output, iconset]);
    return await readFile(output);
  } catch (error) {
    console.warn(
      `iconutil unavailable (${error.message}); writing a PNG-only ICNS without 16/32 px @1x entries.`,
    );
    return encodeIcns(
      ICNS_PNG_ENTRIES.map(([type, size]) => ({ type, png: pngsBySize.get(size) })),
    );
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

async function launchBrowser() {
  const require = createRequire(import.meta.url);
  const { chromium } = require("playwright-core");
  try {
    return await chromium.launch({ headless: true });
  } catch {
    return await chromium.launch({ headless: true, channel: "chrome" });
  }
}

const svgDataUri = (svg) => `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;

async function renderHtml(browser, { width, height, scale = 1, html }) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: scale });
  try {
    await page.setContent(`<!doctype html><html><body style="margin:0">${html}</body></html>`);
    await page.evaluate(() => document.fonts.ready);
    return await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width, height } });
  } finally {
    await page.close();
  }
}

export async function generateBrandAssets() {
  const { main, small } = await readBrandSources();
  const sourceFor = (pixels) => (small && pixels <= SMALL_SOURCE_MAX_PIXELS ? small : main);
  const browser = await launchBrowser();
  const changed = [];
  const record = async (path, content) => {
    if (await writeIfChanged(path, content)) changed.push(path);
  };
  try {
    const fullBleed = async (pixels) =>
      renderHtml(browser, {
        width: pixels,
        height: pixels,
        html: `<img style="display:block;width:${pixels}px;height:${pixels}px" src="${svgDataUri(renderBrandSvg(sourceFor(pixels)))}">`,
      });
    const macGrid = async (pixels) => {
      const tile = pixels * MAC_TILE_FRACTION;
      const inset = (pixels - tile) / 2;
      const shadow = `drop-shadow(0 ${(pixels * 10) / 1024}px ${(pixels * 12) / 1024}px rgb(0 0 0 / 0.3))`;
      return renderHtml(browser, {
        width: pixels,
        height: pixels,
        html: `<img style="position:absolute;left:${inset}px;top:${inset}px;width:${tile}px;height:${tile}px;filter:${shadow}" src="${svgDataUri(renderBrandSvg(sourceFor(tile)))}">`,
      });
    };
    // Menu-bar template image: the bare mark in black on transparency, cropped to the mark's own bounds.
    const trayTemplate = async (pixels) => {
      const source = sourceFor(pixels);
      const markSvg = renderBrandSvg(source, { tile: false, markColor: "#000000" });
      return renderHtml(browser, {
        width: pixels,
        height: pixels,
        html: `<div id="mark" style="width:${pixels}px;height:${pixels}px">${markSvg}</div>
<script>
  const svg = document.querySelector("#mark svg");
  const box = svg.getBBox();
  const pad = Math.max(...[...svg.querySelectorAll("[stroke-width]")].map((node) => Number(node.getAttribute("stroke-width")) / 2), 0);
  const side = Math.max(box.width, box.height) + pad * 2;
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  svg.setAttribute("viewBox", [cx - side / 2, cy - side / 2, side, side].join(" "));
  svg.setAttribute("width", "${pixels}");
  svg.setAttribute("height", "${pixels}");
  svg.style.display = "block";
</script>`,
      });
    };

    const fullBleedPngs = new Map();
    for (const pixels of FULL_BLEED_PNG_SIZES) fullBleedPngs.set(pixels, await fullBleed(pixels));
    for (const [pixels, png] of fullBleedPngs) {
      await record(`${BUILD}/icons/${pixels}x${pixels}.png`, png);
      await record(`public/logo/icons/${pixels}x${pixels}.png`, png);
    }
    // The full-bleed ICO is the web favicon.
    const ico = encodeIco(ICO_SIZES.map((size) => ({ size, png: fullBleedPngs.get(size) })));
    for (const path of ["public/logo/icons/icon.ico", "packages/web/public/favicon.ico"]) {
      await record(path, ico);
    }

    // macOS: the Apple icon grid for the bundle icon, the runtime dock icon (build/icon.png) and the DMG volume icon.
    const macPngs = new Map();
    for (const pixels of new Set(ICONSET_MEMBERS.map(([, size]) => size)))
      macPngs.set(pixels, await macGrid(pixels));
    const icns = await buildIcns(macPngs);
    for (const path of [
      `${BUILD}/icon.icns`,
      `${BUILD}/icon_installer.icns`,
      "public/logo/icons/icon.icns",
    ]) {
      await record(path, icns);
    }
    for (const path of [
      `${BUILD}/icon.png`,
      `${BUILD}/icon_installer.png`,
      "public/icon_512@2x.png",
    ]) {
      await record(path, macPngs.get(1024));
    }

    await record(`${BUILD}/trayTemplate.png`, await trayTemplate(16));
    await record(`${BUILD}/trayTemplate@2x.png`, await trayTemplate(32));

    // DMG background: the committed base art (no logo) with the app icon and product lockup composited on top.
    for (const [scale, suffix] of [
      [1, ""],
      [2, "@2x"],
    ]) {
      const base = await readFile(repoPath(`${BUILD}/dmg_background_base${suffix}.png`));
      const lockupIcon = svgDataUri(renderBrandSvg(main));
      await record(
        `${BUILD}/dmg_background${suffix}.png`,
        await renderHtml(browser, {
          ...DMG_SIZE,
          scale,
          html: `<div style="position:relative;width:${DMG_SIZE.width}px;height:${DMG_SIZE.height}px;background:url(data:image/png;base64,${base.toString("base64")}) 0 0/100% 100%">
  <div style="position:absolute;left:${DMG_LOCKUP_CENTER.x}px;top:${DMG_LOCKUP_CENTER.y}px;transform:translate(-50%,-50%);display:flex;align-items:center;gap:16px;white-space:nowrap">
    <img style="display:block;width:48px;height:48px" src="${lockupIcon}">
    <span style="font:700 50px/1 -apple-system,BlinkMacSystemFont,'SF Pro Display','Segoe UI',sans-serif;letter-spacing:-0.5px;color:#333333">Orvlet</span>
  </div>
</div>`,
        }),
      );
    }

    // Text artifacts: generated React geometry, the sidebar SVG asset, the inline startup/About icons and the favicon.
    for (const [path, text] of await renderBrandTextArtifacts()) await record(path, text);
    const webIndex = await readFile(repoPath(WEB_INDEX_PATH), "utf8");
    await record(
      WEB_INDEX_PATH,
      replaceWebFaviconDataUri(webIndex, fullBleedPngs.get(32).toString("base64")),
    );
  } finally {
    await browser.close();
  }
  return changed;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  if (process.argv.includes("--check")) {
    await checkTextArtifacts();
  } else {
    const changed = await generateBrandAssets();
    console.log(
      changed.length > 0 ? `Updated:\n  ${changed.join("\n  ")}` : "Brand assets already current.",
    );
  }
}
