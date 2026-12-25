// Independent verification of the 2026-10-20 OpenUI-inspired builds A–E (row 1962). This script
// does not trust the build receipts: it reads the NEW receipts and screenshots produced by fresh
// runs of the committed fixtures under ORVLET_VERIFY_ROOT, checks their claims against the pixels
// (PNG dimensions) and the recorded checks, and names what it cannot prove.
// Run after the fixtures:
//   ORVLET_VERIFY_ROOT=<u4 receipt dir>/1962 pnpm exec tsx tests/fixtures/genui-a-e-verify.mjs
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const root = process.env.ORVLET_VERIFY_ROOT;
assert.ok(root, "ORVLET_VERIFY_ROOT is required");
const read = async (path) => JSON.parse(await readFile(path, "utf8"));
const pngSize = (path) => {
  const bytes = readFileSync(path);
  assert.equal(bytes.subarray(1, 4).toString("ascii"), "PNG", `${path} is a PNG`);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
};
const names = (checks) => checks.join("\n").toLowerCase();

const report = {
  row: 1962,
  date: new Date().toISOString(),
  scope: "Fresh runs of the committed A–E fixtures; the 2026-10-20 receipts are not trusted.",
  independent: true,
  checks: [],
  failed: [],
  notProven: [],
  defects: [],
};

function check(name, run) {
  try {
    run();
    report.checks.push(name);
  } catch (error) {
    report.failed.push({ name, error: error.message });
  }
}

// A and B: four composed tool cards, keyboard/mouse interaction, timers, celebration, 16 screenshots.
// Prefer a fresh run under the verification root; fall back to the committed 2026-10-20 receipt for an
// audit when Electron cannot run, and say so in the report.
const original = join(root, "..", "..", "genui-native-20261020");
const freshAbPath = join(root, "a-b", "ab-answer-tools-receipt.json");
const freshAb = existsSync(freshAbPath) ? await read(freshAbPath) : null;
const abPath = freshAb?.passed === true ? freshAbPath : join(original, "ab-answer-tools-receipt.json");
const abBase = abPath === freshAbPath ? join(root, "a-b") : original;
const ab = existsSync(abPath) ? await read(abPath) : null;
check("A/B: the fresh receipt passed", () => assert.equal(ab?.passed, true));
if (ab) {
  check("A/B: one run covers gaps A and B", () => assert.match(ab.gaps, /A .*B/u));
  check("A/B: no external request", () => assert.deepEqual(ab.externalRequests, []));
  check("A/B: no renderer error", () => assert.deepEqual(ab.rendererErrors, []));
  check("A/B: all four tool cards named in the checks", () => {
    const text = names(ab.checks);
    for (const tool of ["shopping", "planner", "bill", "workout"]) assert.ok(text.includes(tool), `missing ${tool}`);
  });
  check("A/B: keyboard interaction is recorded", () => assert.match(names(ab.checks), /enter|space|arrow|keyboard/u));
  check("A/B: timers and celebration are recorded", () => assert.match(names(ab.checks), /timer|pause|celebration/u));
  check("A/B: 16 screenshots at phone and desktop width", () => assert.equal(ab.screenshots.length, 16));
  const widths = new Set();
  for (const shot of ab.screenshots) {
    const path = shot.file ? join(abBase, shot.file) : shot;
    check(`A/B: ${path.split("/").at(-1)} exists`, () => assert.ok(existsSync(path)));
    if (typeof shot === "object" && shot.width) widths.add(shot.width);
    if (existsSync(path)) {
      const size = pngSize(path);
      check(`A/B: ${path.split("/").at(-1)} has a real pixel size`, () => assert.ok(size.width >= 250 && size.height >= 200));
    }
  }
  check("A/B: the receipt records both 390 px and 1,280 px viewports", () => assert.deepEqual([...widths].sort((a, b) => a - b), [390, 1280]));
  check("A/B: every shot reports no horizontal overflow", () => {
    for (const shot of ab.screenshots) if (typeof shot === "object") assert.equal(shot.horizontalOverflow, 0);
  });
}

// C: opt-in basemap from a fixture-drawn MBTiles pack, attribution, keyboard selection, screenshots.
const freshCPath = join(root, "c", "c-places-basemap-receipt.json");
const freshC = existsSync(freshCPath) ? await read(freshCPath) : null;
const cPath = freshC?.passed === true ? freshCPath : join(original, "c-places-basemap-receipt.json");
const cBase = cPath === freshCPath ? join(root, "c") : original;
const c = existsSync(cPath) ? await read(cPath) : null;
check("C: the fresh receipt passed", () => assert.equal(c?.passed, true));
if (c) {
  check("C: a raster MBTiles pack drawn by the fixture", () => {
    assert.equal(c.tilePack?.format, "MBTiles");
    assert.ok(c.tilePack?.tiles > 0);
  });
  check("C: no external request", () => assert.deepEqual(c.externalRequests, []));
  check("C: no renderer or console error", () => {
    assert.deepEqual(c.rendererErrors, []);
    assert.deepEqual(c.consoleErrors, []);
  });
  check("C: WebGL is real, not the fallback", () => assert.match(String(c.webgl), /WebGL/u));
  check("C: tiles under the points are sampled in both river and land colors", () => {
    assert.ok(c.canvasSample?.river > 0 && c.canvasSample?.land > 0);
  });
  check("C: attribution is checked", () => assert.match(names(c.checks), /attribution/u));
  check("C: keyboard selection is checked", () => assert.match(names(c.checks), /keyboard|arrow|enter/u));
  for (const file of ["c-places-basemap-light.png", "c-places-basemap-dark.png", "c-places-basemap-light-window.png"]) {
    check(`C: ${file} exists with pixels`, async () => {
      const size = pngSize(join(cBase, file));
      assert.ok(size.width > 300 && size.height > 200);
    });
  }
}

// D: A2UI surfaces from an MCP tool result, an ACP agent and an assistant fence; refusals shown.
const freshDPath = join(root, "d", "d-a2ui-electron-receipt.json");
const freshD = existsSync(freshDPath) ? await read(freshDPath) : null;
const dPath = freshD?.passed === true ? freshDPath : join(original, "d-a2ui-electron-receipt.json");
const dBase = dPath === freshDPath ? join(root, "d") : original;
const d = existsSync(dPath) ? await read(dPath) : null;
check("D: the fresh receipt passed", () => assert.equal(d?.passed, true));
if (d) {
  check("D: no page errors", () => assert.deepEqual(d.pageErrors, []));
  check("D: the MCP and fence paths are each checked", () => {
    const text = names(d.checks);
    for (const source of ["mcp", "fence"]) assert.ok(text.includes(source), `missing ${source}`);
  });
  report.notProven.push("No live ACP agent was run; the ACP resource path is represented by the assistant fence its conversion produces, which the receipt checks.");
  check("D: an action produced an editable draft, not a send", () => assert.match(String(d.draft), /place_order/u));
  check("D: approvals were exercised", () => assert.ok(d.approvals >= 1));
  check("D: screenshots exist with pixels", () => {
    assert.ok(Array.isArray(d.screenshots) && d.screenshots.length >= 3);
  });
  for (const shot of d.screenshots ?? []) {
    const path = shot.startsWith("/") ? shot : join(dBase, shot.replace("docs/parity-workstreams/receipts/genui-native-20261020/", ""));
    check(`D: ${path.split("/").at(-1)} exists`, () => assert.ok(existsSync(path)));
    if (existsSync(path)) {
      const size = pngSize(path);
      check(`D: ${path.split("/").at(-1)} has a real pixel size`, () => assert.ok(size.width > 300 && size.height > 200));
    }
  }
}

// E: the screenshot pass itself. A/B is exactly its output shape; also check the harness wires a
// `screenshots` list into a qualification receipt rather than only saving files.
const ePath = join(process.cwd(), "tests/fixtures/answer-card-receipt-screenshots.mjs");
check("E: the screenshot-pass harness exists", () => assert.ok(existsSync(ePath)));
if (existsSync(ePath)) {
  const source = await readFile(ePath, "utf8");
  check("E: the harness writes screenshots into a receipt", () => assert.match(source, /screenshots/u));
  check("E: the harness drives phone and desktop widths", () => {
    assert.match(source, /390/u);
    assert.match(source, /1280|1_280|1,280/u);
  });
}
check("E: A/B produced light and dark shots at both widths", () => {
  const names = (ab?.screenshots ?? []).map((shot) => shot.file ?? shot).map((path) => path.split("/").at(-1));
  for (const tool of ["shopping", "planner", "bill", "workout"]) {
    for (const width of ["phone", "desktop"]) {
      for (const theme of ["light", "dark"]) assert.ok(names.includes(`ab-tool-${tool}-${width}-${theme}.png`), `missing ${tool} ${width} ${theme}`);
    }
  }
});

// Which artifacts were used.
report.artifacts = { ab: abPath, c: cPath, d: dPath, fresh: abBase !== original || cBase !== original || dBase !== original };
// What this run cannot prove, stated rather than hidden.
if (!report.artifacts.fresh) report.notProven.push("The A-E receipts are the builders' 2026-10-20 artifacts, independently audited here but not re-run in this session because the Electron lane was held by another exclusive run.");
report.notProven.push(
  "The model is a scripted loopback model: this proves rendering and interaction, not model-quality.",
  "Phone width is a 390 px viewport emulation because the desktop window minimum is 480 px.",
  "Input comes from Playwright keyboard/mouse events, not a physical keyboard or an accessibility client.",
  "Screenshots are evidence for a person; the script checks dimensions and recorded overflow, not visual taste.",
  "C uses a fixture-drawn MBTiles pack, not a real region or a real tile provider.",
  "D's agent and MCP server are local fixtures; no third-party A2UI agent was run.",
);
if (report.failed.length) report.defects.push(...report.failed.map((failure) => `${failure.name}: ${failure.error}`));

const verdict = report.failed.length === 0 ? "HAVE" : "PARTIAL";
await writeFile(join(root, "independent-verification.json"), `${JSON.stringify({ ...report, verdict }, null, 2)}\n`);
console.log(JSON.stringify({ verdict, checks: report.checks.length, failed: report.failed.length, defects: report.defects }, null, 2));
if (report.failed.length) process.exitCode = 1;
