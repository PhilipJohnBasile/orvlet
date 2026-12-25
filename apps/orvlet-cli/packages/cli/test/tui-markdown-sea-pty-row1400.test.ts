// specs/tui.md "Diagrams, math and links" (row 1400), packaged CLI: the single-executable CLI built by
// `node scripts/build-sea.mjs` runs in a PTY, imports an Orvlet task bundle through the composer and
// its raw bytes are parsed by a real terminal emulator engine (xterm.js headless 5.5.0, whose parser
// owns OSC 8). A click on a cell opens the URI the emulator's link service holds for that cell.
// The tests are skipped when the host SEA binary has not been built.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/tui-markdown-sea-pty-row1400.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import xterm from "@xterm/headless";
import { parseTaskBundle } from "@orvlet/shared/task-bundle";
import { hostTarget, outputBinaryName, supportedTargets } from "../scripts/sea-targets.mjs";

const testDirectory = dirname(fileURLToPath(import.meta.url));
const fixture = resolve(testDirectory, "fixtures/tui-markdown-sea-pty.py");
const target = hostTarget();
const binary = supportedTargets.includes(target) ? resolve(testDirectory, "../dist", outputBinaryName(target)) : undefined;
const skip = !binary || !existsSync(binary) ? "needs the host SEA binary (`node scripts/build-sea.mjs` in apps/orvlet-cli/packages/cli)" : false;
const COLS = 100;
const ROWS = 60;

const fence = "`".repeat(3);
// A model reply as the runtime stores it: an Orvlet task bundle keeps entry text verbatim on import.
const reply = [
  "LINKS_READY",
  "Docs: [the Orvlet guide](https://example.com/guide?a=1) and bare https://example.org/bare-path here.",
  "",
  "Unsafe: [credential](https://user:secret@example.com/x) stays plain.",
  "",
  `${fence}mermaid`,
  "flowchart LR",
  "  Alpha[Start] --> Beta[Finish]",
  fence,
  "",
  "$$\\frac{a}{b} + \\sqrt{x}$$",
  "",
  "- [x] checked item",
  "- [ ] open item",
].join("\n");
const bundle = {
  format: "orvlet-task",
  version: 1,
  exportedAt: "2026-10-08T12:00:00.000Z",
  title: "Row 1400 transcript rendering",
  source: { kind: "orvlet", app: "Orvlet" },
  redaction: { applied: false, count: 0 },
  entries: [
    { kind: "user", text: "Show links." },
    { kind: "assistant", text: reply },
  ],
  fileChanges: [],
};

type Run = { bytes: Buffer; events: string[]; exitCode: number | null };
function run(identity: { xtversion?: string; termProgram?: string; colorterm?: string }): Run {
  const directory = mkdtempSync(join(tmpdir(), "orvlet-row1400-bundle-"));
  try {
    const bundlePath = join(directory, "row1400-task.json");
    const parsed = parseTaskBundle(bundle);
    assert.ok(parsed.ok, `the fixture is a valid task bundle: ${parsed.ok ? "" : parsed.error}`);
    writeFileSync(bundlePath, JSON.stringify(bundle));
    const python = spawnSync("python3", [fixture, binary!, bundlePath, identity.xtversion ?? "", identity.termProgram ?? "", identity.colorterm ?? ""], {
      encoding: "utf8",
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
        ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
      },
      maxBuffer: 16 * 1024 * 1024,
      timeout: 110_000,
    });
    assert.equal(python.error, undefined, python.error?.message);
    assert.equal(python.status, 0, `PTY fixture failed.\nstdout:\n${python.stdout.slice(-2000)}\nstderr:\n${python.stderr}`);
    const result = JSON.parse(python.stdout.trim()) as { output: string; events: string[]; exitCode: number | null };
    return { bytes: Buffer.from(result.output, "base64"), events: result.events, exitCode: result.exitCode };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

type Screen = { rows: string[]; linkAt(row: number, column: number): string | undefined };
// The transcript frame is read before the CLI leaves the alternate screen on SIGTERM.
async function parseTranscriptFrame(bytes: Buffer): Promise<Screen> {
  const leave = bytes.lastIndexOf("\x1b[?1049l");
  const frame = leave >= 0 ? bytes.subarray(0, leave) : bytes;
  const terminal = new xterm.Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
  await new Promise<void>((done) => terminal.write(frame, done));
  const core = (terminal as unknown as {
    _core: {
      buffer: { lines: { get(row: number): { translateToString(trim: boolean): string; _extendedAttrs: Record<number, { urlId?: number } | undefined> } } };
      _oscLinkService: { getLinkData(id: number): { uri: string } | undefined };
    };
  })._core;
  const rows = Array.from({ length: ROWS }, (_unused, row) => core.buffer.lines.get(row).translateToString(true));
  return {
    rows,
    linkAt(row, column) {
      const id = core.buffer.lines.get(row)._extendedAttrs[column]?.urlId;
      return id ? core._oscLinkService.getLinkData(id)?.uri : undefined;
    },
  };
}
const rowOf = (screen: Screen, needle: string) => {
  const row = screen.rows.findIndex((line) => line.includes(needle));
  assert.ok(row >= 0, `"${needle}" is on screen:\n${screen.rows.join("\n")}`);
  return row;
};

function assertTranscriptFeatures(screen: Screen) {
  rowOf(screen, "Imported 3 messages from an Orvlet task bundle");
  rowOf(screen, "Diagram (Mermaid, drawn as text):");
  rowOf(screen, "[Start] ──▶ [Finish]");
  assert.ok(screen.rows.some((line) => /^\s*─ \+ √x/u.test(line)), "display math fraction and root");
  rowOf(screen, "☑ checked item");
  rowOf(screen, "☐ open item");
}

function assertCleanExit(result: Run) {
  // SIGTERM ends the CLI promptly and it restores the terminal (leaves the alternate screen).
  assert.equal(result.exitCode, 143, result.events.join("\n"));
  assert.ok(result.bytes.includes("\x1b[?1049l"), "the alternate screen is left on exit");
}

/** Every non-empty URI the CLI wrote as an OSC 8 hyperlink (`ESC ] 8 ; params ; URI` ended by BEL or ST). */
function osc8Destinations(raw: string): string[] {
  const destinations: string[] = [];
  for (let at = raw.indexOf("\x1b]8;"); at >= 0; at = raw.indexOf("\x1b]8;", at + 4)) {
    const params = raw.indexOf(";", at + 4);
    const ends = [raw.indexOf("\x07", params), raw.indexOf("\x1b", params)].filter((index) => index >= 0);
    const uri = raw.slice(params + 1, Math.min(...ends));
    if (uri) destinations.push(uri);
  }
  return destinations;
}

async function assertHyperlinks(result: Run) {
  const raw = result.bytes.toString("latin1");
  assert.ok(raw.includes("\x1b]8;"), "the packaged CLI emits OSC 8 to a hyperlink-capable terminal");
  // Exactly the two safe links: no credential-bearing or delimiter-wrapped destination is written.
  assert.deepEqual(new Set(osc8Destinations(raw)), new Set(["https://example.com/guide?a=1", "https://example.org/bare-path"]));
  const screen = await parseTranscriptFrame(result.bytes);
  assertTranscriptFeatures(screen);
  const guide = rowOf(screen, "https://example.com/guide?a=1");
  const guideColumn = screen.rows[guide]!.indexOf("https://example.com/guide?a=1");
  for (const offset of [0, 10, "https://example.com/guide?a=1".length - 1]) {
    assert.equal(screen.linkAt(guide, guideColumn + offset), "https://example.com/guide?a=1");
  }
  assert.equal(screen.linkAt(guide, 0), undefined, "plain text opens nothing");
  const bare = rowOf(screen, "<https://example.org/bare-");
  const bareStart = screen.rows[bare]!.indexOf("https://example.org/bare-");
  assert.equal(screen.linkAt(bare, bareStart), "https://example.org/bare-path");
  assert.equal(screen.linkAt(bare + 1, screen.rows[bare + 1]!.indexOf("path")), "https://example.org/bare-path");
  const unsafe = rowOf(screen, "https://user:secret@example.com/x");
  for (let column = 0; column < COLS; column += 1) assert.equal(screen.linkAt(unsafe, column), undefined);
  assertCleanExit(result);
}

test("packaged CLI: an XTVERSION-identified OSC 8 terminal gets Mermaid, math, checkboxes and exact links", { skip, timeout: 120_000 }, async () => {
  await assertHyperlinks(run({ xtversion: "WezTerm 20240203", termProgram: "WezTerm" }));
});

test("packaged CLI: a truecolor terminal without XTVERSION (the identity Terminal.app 2.15 presents) gets OSC 8", { skip, timeout: 120_000 }, async () => {
  await assertHyperlinks(run({ termProgram: "Apple_Terminal", colorterm: "truecolor" }));
});

test("packaged CLI: a terminal that reports no hyperlink support gets readable text and no OSC 8", { skip, timeout: 120_000 }, async () => {
  const result = run({});
  assert.ok(!result.bytes.toString("latin1").includes("\x1b]8;"));
  const screen = await parseTranscriptFrame(result.bytes);
  assertTranscriptFeatures(screen);
  rowOf(screen, "https://example.com/guide?a=1");
  rowOf(screen, "<https://example.org/bare-");
  assertCleanExit(result);
});
