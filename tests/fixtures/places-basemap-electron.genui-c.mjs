// Gap C real-app acceptance (specs/places-basemap.md): an isolated profile whose places map background
// is a raster MBTiles pack drawn by this fixture (no download), a scripted loopback model streaming the
// Lisbon places card, the basemap turned on, tiles served by the Local Host through the
// orvlet-map-tile protocol under the points and route, keyboard selection on the map, the attribution,
// and light and dark screenshots. No tile host, routing service or model-quality claim.
// Run: ORVLET_FIXTURE_OUTPUT=<dir> pnpm exec tsx tests/fixtures/places-basemap-electron.genui-c.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, quitDesktop, waitFor } from "./desktop-acceptance-helpers.mjs";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite");

const output = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(output, "ORVLET_FIXTURE_OUTPUT is required");
await mkdir(output, { recursive: true });
const cardLine = (await readFile(new URL("./learning-places.jsonl", import.meta.url), "utf8")).trim();
const PROMPT = "GenUI-C: plan two days in Lisbon on a map.";

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc(body));
  return Buffer.concat([length, body, sum]);
}
/** An RGB PNG from a per-pixel color function. */
function png(width, height, color) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const rows = Buffer.alloc(height * (width * 3 + 1));
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    rows[row] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = color(x, y);
      rows[row + 1 + x * 3] = r;
      rows[row + 2 + x * 3] = g;
      rows[row + 3 + x * 3] = b;
    }
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

// Web Mercator helpers.
const lonOf = (x, z) => (x / 2 ** z) * 360 - 180;
const latOf = (y, z) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI;
const tileX = (lon, z) => Math.floor(((lon + 180) / 360) * 2 ** z);
const tileY = (lat, z) => Math.floor(((1 - Math.log(Math.tan((lat * Math.PI) / 180) + 1 / Math.cos((lat * Math.PI) / 180)) / Math.PI) / 2) * 2 ** z);

/** A fixture cartography of the area: a river to the south, a park, a street grid. Not real data. */
function fixtureColor(lat, lon) {
  const shore = 38.6955 + 0.002 * Math.sin(lon * 60);
  if (lat < shore) return [170, 205, 235];
  if (lat > 38.703 && lat < 38.709 && lon > -9.165 && lon < -9.152) return [196, 226, 186];
  const street = 0.0035;
  const nearLine = (value) => Math.abs(value / street - Math.round(value / street)) < 0.06;
  if (nearLine(lat) || nearLine(lon + 0.0012)) return [255, 255, 255];
  if (Math.abs(lat - (38.7 + (lon + 9.2) * 0.25)) < 0.0004) return [246, 205, 120];
  return [238, 234, 226];
}

function writePack(path) {
  const database = new DatabaseSync(path);
  database.exec("CREATE TABLE metadata (name TEXT, value TEXT); CREATE TABLE tiles (zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB);");
  const meta = database.prepare("INSERT INTO metadata VALUES (?, ?)");
  const bounds = { west: -9.26, south: 38.66, east: -9.08, north: 38.75 };
  for (const [name, value] of Object.entries({
    name: "Orvlet fixture tiles",
    format: "png",
    minzoom: "10",
    maxzoom: "15",
    bounds: `${bounds.west},${bounds.south},${bounds.east},${bounds.north}`,
    attribution: "Fixture cartography drawn by the test (not real map data)",
  }))
    meta.run(name, value);
  const insert = database.prepare("INSERT INTO tiles VALUES (?, ?, ?, ?)");
  let count = 0;
  for (let z = 10; z <= 15; z++) {
    for (let x = tileX(bounds.west, z); x <= tileX(bounds.east, z); x++) {
      for (let y = tileY(bounds.north, z); y <= tileY(bounds.south, z); y++) {
        const size = 256;
        const tile = png(size, size, (px, py) => fixtureColor(latOf(y + py / size, z), lonOf(x + px / size, z)));
        insert.run(z, x, 2 ** z - 1 - y, tile);
        count++;
      }
    }
  }
  database.close();
  return count;
}

let modelRequests = 0;
const server = createServer(async (request, response) => {
  const chunks = [];
  for await (const part of request) chunks.push(part);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  const base = { id: "basemap-fixture", created: 1, model: "fixture-model" };
  if (!body.stream) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ...base, choices: [{ message: { role: "assistant", content: "Lisbon trip" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    return;
  }
  modelRequests++;
  const content = `Here is a map of the trip.\n\n\`\`\`orvlet-ui\n${cardLine}\n\`\`\`\n\nPick the stops you want.`;
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`);
  response.end(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const fixture = await createAcpHome(server.address().port);
const packPath = join(fixture.home, "maps", "lisbon-fixture.mbtiles");
await mkdir(join(fixture.home, "maps"), { recursive: true });
const tileCount = writePack(packPath);
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: process.env.ORVLET_FIXTURE_HARDWARE_ACCELERATION === "1",
    companionPetEnabled: false,
    computerUseEnabled: false,
    voiceInputEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    appearancePreferences: { version: 1, placesBasemap: { kind: "pack", path: packPath, name: "lisbon-fixture.mbtiles" } },
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }),
);
const report = {
  passed: false,
  gap: "C (places basemap)",
  source: JSON.parse(await readFile("packages/desktop/out/metadata/build-meta.json", "utf8")),
  provider: "Scripted loopback model; no model-quality claim",
  tilePack: { format: "MBTiles", tiles: tileCount, zooms: "10-15", drawnBy: "this fixture" },
  checks: [],
  webgl: null,
  externalRequests: [],
  rendererErrors: [],
  consoleErrors: [],
};
let app, page;
try {
  ({ app, page } = await launchDesktop(fixture, "Places basemap acceptance", {
    backgroundAcceptance: true,
    // The helper always passes --disable-gpu; WebGL then needs Chromium's software rasterizer.
    extraArgs: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader", "--ignore-gpu-blocklist"],
  }));
  page.on("pageerror", (error) => report.rendererErrors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") report.consoleErrors.push(message.text().slice(0, 400));
  });
  page.on("request", (request) => {
    const url = request.url();
    if (/^https?:/u.test(url) && !/^https?:\/\/(127\.0\.0\.1|localhost)/u.test(url)) report.externalRequests.push(url);
  });
  await page.setViewportSize({ width: 1280, height: 900 }).catch(() => {});
  report.webgl = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    return context ? String(context.getParameter(context.VERSION)) : null;
  });
  assert.ok(report.webgl, "WebGL is available in the renderer for this run");
  await page.getByTestId(`workspace-item-${fixture.workspace}`).click();
  await page.getByTestId("v4-composer-input").fill(PROMPT);
  await page.getByTestId("v4-composer-send").click();
  const card = page.locator('[data-answer-component="places"]');
  await card.waitFor({ timeout: 60_000 });
  await page.getByText("Pick the stops you want.", { exact: false }).waitFor();
  const requestsAfterAnswer = modelRequests;
  const mode = () => card.locator("[data-places-basemap-mode]").getAttribute("data-places-basemap-mode");
  assert.equal(await mode(), "schematic", "the card starts schematic");
  const toggle = card.locator("[data-places-basemap-toggle]");
  assert.equal(await toggle.getAttribute("aria-pressed"), "false");
  report.checks.push("With a tile pack chosen, the places card still starts as the schematic map and offers Show map background, off.");

  await toggle.click();
  await card.locator('[data-places-basemap="ready"]').waitFor({ timeout: 60_000 }).catch(async (error) => {
    const fallback = await card.locator("[data-places-basemap-fallback]").innerText().catch(() => "");
    throw new Error(`Basemap did not become ready (${fallback || String(error)})`);
  });
  assert.equal(await mode(), "basemap");
  assert.equal(await toggle.getAttribute("aria-pressed"), "true");
  const canvasSize = await card.locator("canvas").first().evaluate((canvas) => ({ width: canvas.width, height: canvas.height }));
  assert.ok(canvasSize.width > 100 && canvasSize.height > 100, "the map canvas is drawn");
  const attribution = await card.locator("[data-places-attribution]").innerText();
  assert.match(attribution, /Map tiles: lisbon-fixture\.mbtiles · Fixture cartography drawn by the test \(not real map data\)\. Legs are straight-line distances; no routing\./u);
  assert.equal(await card.locator("[data-places-route]").getAttribute("data-places-route"), "belem,jeronimos");
  // The tiles under the points come from the pack: sample the canvas for the fixture's river color.
  await page.waitForTimeout(1_000);
  // Sample the rendered pixels (a screenshot of the map, decoded by the page) for the pack's colors.
  const shot = (await card.locator("[data-places-basemap]").screenshot()).toString("base64");
  const sampled = await page.evaluate(async (data) => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const copy = document.createElement("canvas");
    copy.width = image.width;
    copy.height = image.height;
    const context = copy.getContext("2d");
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, copy.width, copy.height).data;
    let river = 0;
    let land = 0;
    for (let index = 0; index < pixels.length; index += 4 * 7) {
      const [r, g, b] = [pixels[index], pixels[index + 1], pixels[index + 2]];
      if (Math.abs(r - 170) < 14 && Math.abs(g - 205) < 14 && Math.abs(b - 235) < 14) river++;
      if (Math.abs(r - 238) < 10 && Math.abs(g - 234) < 10 && Math.abs(b - 226) < 10) land++;
    }
    return { river, land };
  }, shot);
  report.canvasSample = sampled;
  assert.ok(sampled.river > 0 && sampled.land > 0, `tile pixels are drawn (${JSON.stringify(sampled)})`);
  report.checks.push(`Show map background loads maplibre-gl lazily and draws the pack's raster tiles (canvas ${canvasSize.width}x${canvasSize.height}; river and land pixels ${sampled.river}/${sampled.land}) with the pack attribution shown and the route over the tiles.`);

  const points = card.locator("button[data-places-point]");
  assert.ok((await points.count()) >= 3);
  await card.locator('button[data-places-point="belem"]').focus();
  await page.keyboard.press("ArrowRight");
  const focused = await page.evaluate(() => document.activeElement?.getAttribute("data-places-point"));
  assert.ok(focused && focused !== "belem", "arrow keys move between points on the basemap");
  await page.keyboard.press("Enter");
  const wrapper = card.locator("[data-places-selected]");
  await waitFor(async () => (await wrapper.getAttribute("data-places-selected")) === focused, "keyboard selection on the basemap");
  assert.equal(await card.locator(`[data-places-card="${focused}"]`).count(), 1);
  assert.equal(await card.locator(`button[data-places-point="${focused}"]`).getAttribute("aria-pressed"), "true");
  report.checks.push(`On the basemap, points are buttons: Arrow keys move focus and Enter selects (${focused}).`);
  assert.equal(modelRequests, requestsAfterAnswer, "controls send no model request");
  assert.deepEqual(report.externalRequests, [], "no external network request");

  await card.scrollIntoViewIfNeeded();
  await card.screenshot({ path: join(output, "c-places-basemap-light.png") });
  await page.screenshot({ path: join(output, "c-places-basemap-light-window.png") });
  await app.evaluate(({ nativeTheme }) => {
    nativeTheme.themeSource = "dark";
  });
  await page.emulateMedia({ colorScheme: "dark" });
  await waitFor(() => page.evaluate(() => document.documentElement.classList.contains("dark")), "dark theme");
  await page.waitForTimeout(800);
  await card.screenshot({ path: join(output, "c-places-basemap-dark.png") });
  report.checks.push("Light and dark screenshots of the card with its basemap (c-places-basemap-light.png, c-places-basemap-dark.png).");

  await toggle.click();
  await waitFor(async () => (await mode()) === "schematic", "back to schematic");
  assert.equal(await wrapper.getAttribute("data-places-selected"), focused, "turning the basemap off keeps the selection");
  report.checks.push("Turning the basemap off returns to the schematic map and keeps the selection.");
  assert.deepEqual(report.rendererErrors, []);
  report.passed = true;
} catch (error) {
  report.error = String(error);
  if (page) await page.screenshot({ path: join(output, "c-failure.png") }).catch(() => {});
  throw error;
} finally {
  if (app) await quitDesktop(app).catch(() => {});
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await writeFile(join(output, "c-places-basemap-receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report));
}
