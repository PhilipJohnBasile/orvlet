#!/usr/bin/env node
// Verify the TUI looks (specs/tui-retro-look.md) in disposable PTYs.
//
//   node scripts/verify-tui-look-pty.mjs <out-dir> [--runs N]
//
// Starts the real TUI renderer (apps/orvlet-cli/packages/tui/test/fixtures/look-pty.ts, fixture
// prompt handler, no provider) in a POSIX PTY for each case, waits for the composer, optionally
// submits a prompt to show the busy spinner, then writes per case: the raw terminal bytes
// (<case>.ansi) and the cell grid a VT parser (@xterm/headless) made of them (<case>.cells.json),
// plus receipt.json with assertions and startup timings (time from spawn to the first frame that
// shows the composer, median of N runs, retro versus classic). The cell grid shows what a VT parser
// decoded, not how a particular terminal application displays it. Throwaway HOME; kills only the
// processes it starts.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const pty = require("node-pty");
const { Terminal } = require("@xterm/headless");

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tuiDir = join(repo, "apps/orvlet-cli/packages/tui");
const fixture = "test/fixtures/look-pty.ts";
const outDir = resolve(process.argv[2] ?? "");
if (!process.argv[2]) throw new Error("Usage: node scripts/verify-tui-look-pty.mjs <out-dir> [--runs N]");
const runsIndex = process.argv.indexOf("--runs");
const timingRuns = runsIndex > 0 ? Number(process.argv[runsIndex + 1]) : 7;
mkdirSync(outDir, { recursive: true });
const home = mkdtempSync(join(tmpdir(), "orvlet-look-pty-"));

const TRUECOLOR = { TERM: "xterm-256color", COLORTERM: "truecolor" };
const cases = [
  { name: "retro-80x24", look: "retro", cols: 80, rows: 24, env: TRUECOLOR },
  { name: "retro-120x40", look: "retro", cols: 120, rows: 40, env: TRUECOLOR },
  { name: "retro-busy-80x24", look: "retro", cols: 80, rows: 24, env: TRUECOLOR, submit: "show the spinner" },
  { name: "retro-light-120x40", look: "retro", cols: 120, rows: 40, env: TRUECOLOR, theme: "light" },
  { name: "retro-256-80x24", look: "retro", cols: 80, rows: 24, env: { TERM: "xterm-256color" } },
  { name: "retro-16-80x24", look: "retro", cols: 80, rows: 24, env: { TERM: "xterm" } },
  { name: "retro-no-color-80x24", look: "retro", cols: 80, rows: 24, env: { ...TRUECOLOR, NO_COLOR: "1" } },
  { name: "classic-80x24", look: "classic", cols: 80, rows: 24, env: TRUECOLOR },
  { name: "classic-120x40", look: "classic", cols: 120, rows: 40, env: TRUECOLOR },
  { name: "plain-80x24", look: "plain", cols: 80, rows: 24, env: TRUECOLOR },
  { name: "plain-120x40", look: "plain", cols: 120, rows: 40, env: TRUECOLOR },
  { name: "retro-narrow-48x20", look: "retro", cols: 48, rows: 20, env: TRUECOLOR },
];

const READY = "Type a prompt";
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function spawnCase(entry) {
  const env = {
    PATH: process.env.PATH,
    LANG: "en_US.UTF-8",
    HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_CACHE_HOME: join(home, "cache"),
    ...entry.env,
  };
  const start = performance.now();
  const child = pty.spawn(process.execPath, ["--import", "tsx", fixture, entry.look, entry.theme ?? "dark"], {
    cols: entry.cols,
    rows: entry.rows,
    cwd: tuiDir,
    env,
    name: env.TERM ?? "xterm",
  });
  let output = "";
  let readyMs;
  child.onData((data) => {
    output += data;
    if (readyMs === undefined && output.includes(READY)) readyMs = performance.now() - start;
  });
  let exited = false;
  child.onExit(() => {
    exited = true;
  });
  return {
    child,
    output: () => output,
    readyMs: () => readyMs,
    exited: () => exited,
    async stop() {
      if (!exited) child.kill("SIGTERM");
      for (let waited = 0; !exited && waited < 3000; waited += 50) await sleep(50);
      if (!exited) child.kill("SIGKILL");
    },
  };
}

async function waitFor(predicate, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return true;
    await sleep(25);
  }
  return predicate();
}

function cellColor(cell, kind) {
  const isRgb = kind === "fg" ? cell.isFgRGB() : cell.isBgRGB();
  const isPalette = kind === "fg" ? cell.isFgPalette() : cell.isBgPalette();
  const value = kind === "fg" ? cell.getFgColor() : cell.getBgColor();
  if (isRgb) return `#${value.toString(16).padStart(6, "0")}`;
  if (isPalette) return value;
  return null;
}

async function cellGrid(entry, bytes) {
  const terminal = new Terminal({ cols: entry.cols, rows: entry.rows, allowProposedApi: true, scrollback: 0 });
  await new Promise((done) => terminal.write(bytes, done));
  const buffer = terminal.buffer.active;
  const lines = [];
  for (let y = 0; y < entry.rows; y += 1) {
    const line = buffer.getLine(buffer.viewportY + y);
    const cells = [];
    for (let x = 0; x < entry.cols; x += 1) {
      const cell = line?.getCell(x);
      if (!cell) {
        cells.push({ ch: " ", w: 1, fg: null, bg: null });
        continue;
      }
      cells.push({
        ch: cell.getChars() || " ",
        w: cell.getWidth(),
        fg: cellColor(cell, "fg"),
        bg: cellColor(cell, "bg"),
        bold: Boolean(cell.isBold()),
        inverse: Boolean(cell.isInverse()),
      });
    }
    lines.push(cells);
  }
  const text = lines.map((cells) => cells.map((cell) => (cell.w === 0 ? "" : cell.ch)).join("").trimEnd()).join("\n");
  terminal.dispose();
  return { cols: entry.cols, rows: entry.rows, theme: entry.theme ?? "dark", text, lines };
}

/** An SGR parameter list that sets a colour (anything but the defaults 39/49). */
function paintsColour(code) {
  return code.split(";").filter(Boolean).map(Number).some((p) =>
    p === 38 || p === 48 || (p >= 30 && p <= 37) || (p >= 40 && p <= 47) || (p >= 90 && p <= 97) || (p >= 100 && p <= 107));
}

const SGR_PATTERN = new RegExp(`${String.fromCharCode(27)}\\[([0-9;]*)m`, "g");
const sgr = (bytes) => [...new Set([...bytes.matchAll(SGR_PATTERN)].map((match) => match[1]))];

const results = [];
for (const entry of cases) {
  const run = spawnCase(entry);
  try {
    const ready = await waitFor(() => run.readyMs() !== undefined, 30_000);
    if (ready && entry.submit) {
      run.child.write(`${entry.submit}\r`);
      await waitFor(() => run.output().includes("esc to interrupt"), 10_000);
      await sleep(400);
    } else {
      await sleep(900);
    }
    const bytes = run.output();
    writeFileSync(join(outDir, `${entry.name}.ansi`), bytes);
    const grid = await cellGrid(entry, bytes);
    writeFileSync(join(outDir, `${entry.name}.cells.json`), JSON.stringify(grid));
    writeFileSync(join(outDir, `${entry.name}.txt`), `${grid.text}\n`);
    const codes = sgr(bytes);
    const checks = {
      ready,
      fits: grid.text.split("\n").every((line) => [...line].length <= entry.cols),
      ...(entry.look === "retro" && entry.cols >= 56 && !entry.submit ? { banner: grid.text.includes("LOCAL-FIRST AI WORKBENCH") } : {}),
      ...(entry.look === "retro" && entry.cols < 56 ? { compactBanner: grid.text.includes("ORVLET") && !grid.text.includes("WORKBENCH") } : {}),
      ...(entry.look === "retro" ? { doubleFrame: grid.text.includes("╡ Build ╞") || grid.text.includes("╡ Build") } : {}),
      ...(entry.look === "plain" ? { ascii: [...grid.text].every((char) => char.charCodeAt(0) < 128) } : {}),
      ...(entry.env.NO_COLOR || entry.look === "plain"
        ? {
            // Visible result: no glyph has a colour and no cell a background. OpenTUI 0.2.15 still
            // writes blank cells with a 24-bit white foreground (no glyph shows it); the raw codes
            // are kept in the receipt (sgrCodes, blankCellOnlyColourCodes).
            noVisibleColour: grid.lines.every((cells) => cells.every((cell) => cell.bg === null && (cell.ch === " " || cell.fg === null))),
          }
        : {}),
      ...(entry.submit ? { spinner: /▕[ █▓▒░]{6}▏/.test(grid.text) } : {}),
    };
    results.push({
      name: entry.name, look: entry.look, cols: entry.cols, rows: entry.rows, env: entry.env, readyMs: run.readyMs(), checks,
      sgrCodes: codes.slice(0, 40),
      colourCodes: codes.filter(paintsColour).length,
    });
  } finally {
    await run.stop();
  }
}

// Startup timing: spawn to the first frame that shows the composer, retro versus classic.
const timings = { retro: [], classic: [] };
for (let index = 0; index < timingRuns; index += 1) {
  for (const look of index % 2 === 0 ? ["retro", "classic"] : ["classic", "retro"]) {
    const run = spawnCase({ look, cols: 80, rows: 24, env: TRUECOLOR });
    try {
      await waitFor(() => run.readyMs() !== undefined, 30_000);
      timings[look].push(run.readyMs());
    } finally {
      await run.stop();
    }
  }
}
const median = (values) => {
  const sorted = values.filter((value) => typeof value === "number").sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;
};
const startup = {
  runs: timingRuns,
  retroMs: timings.retro,
  classicMs: timings.classic,
  retroMedianMs: median(timings.retro),
  classicMedianMs: median(timings.classic),
};
startup.medianDeltaMs = startup.retroMedianMs !== null && startup.classicMedianMs !== null
  ? Number((startup.retroMedianMs - startup.classicMedianMs).toFixed(1))
  : null;

rmSync(home, { recursive: true, force: true });
const passed = results.every((result) => Object.values(result.checks).every(Boolean));
const receipt = {
  passed,
  generatedAt: new Date().toISOString(),
  node: process.version,
  note: "Cell grids show what @xterm/headless decoded from the PTY bytes; not a specific terminal application's rendering.",
  results,
  startup,
};
writeFileSync(join(outDir, "receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`);
console.log(JSON.stringify({ passed, cases: results.map((result) => [result.name, result.checks]), startup }, null, 2));
process.exit(passed ? 0 : 1);
