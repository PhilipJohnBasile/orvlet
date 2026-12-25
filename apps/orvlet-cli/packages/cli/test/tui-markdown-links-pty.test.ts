// specs/tui.md "Diagrams, math and links": the production full-screen TUI runs in a PTY and its raw
// bytes are parsed by a real terminal emulator engine (xterm.js headless 5.5.0, whose parser owns
// OSC 8). A click on a cell opens the URI the emulator's link service holds for that cell, so the
// assertions read exactly what an OSC 8 terminal would open.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/tui-markdown-links-pty.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import xterm from "@xterm/headless";

const testDirectory = dirname(fileURLToPath(import.meta.url));
const repository = resolve(testDirectory, "../../../../..");
const pythonFixture = resolve(testDirectory, "fixtures/tui-markdown-links-pty.py");
const tuiFixture = resolve(testDirectory, "fixtures/tui-markdown-links-pty.ts");

function capture(mode: "xtversion" | "plain", fixture = tuiFixture, minimumSeconds = 0, extraEnv: Record<string, string> = {}): Buffer {
  const run = spawnSync("python3", [pythonFixture, process.execPath, repository, fixture, mode, String(minimumSeconds)], {
    cwd: repository,
    encoding: "utf8",
    env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), ...(process.env.LANG ? { LANG: process.env.LANG } : {}), ...extraEnv },
    maxBuffer: 4 * 1024 * 1024,
    timeout: 40_000,
  });
  assert.equal(run.error, undefined, run.error?.message);
  assert.equal(run.status, 0, `PTY fixture failed.\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
  return Buffer.from((JSON.parse(run.stdout.trim()) as { output: string }).output, "base64");
}

type Screen = { rows: string[]; linkAt(row: number, column: number): string | undefined };
async function parse(bytes: Buffer): Promise<Screen> {
  const terminal = new xterm.Terminal({ cols: 100, rows: 40, allowProposedApi: true });
  await new Promise<void>((done) => terminal.write(bytes, done));
  // xterm.js keeps the OSC 8 destination in its link service and an id on the cell's extended attributes.
  const core = (terminal as unknown as {
    _core: {
      buffer: { lines: { get(row: number): { translateToString(trim: boolean): string; _extendedAttrs: Record<number, { urlId?: number } | undefined> } } };
      _oscLinkService: { getLinkData(id: number): { uri: string } | undefined };
    };
  })._core;
  const rows = Array.from({ length: 40 }, (_unused, row) => core.buffer.lines.get(row).translateToString(true));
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

test("an OSC 8 terminal opens the exact HTTPS destination; credential links never become hyperlinks", async () => {
  const bytes = capture("xtversion");
  const raw = bytes.toString("latin1");
  assert.ok(raw.includes("\x1b]8;"), "the production renderer emits OSC 8 for a hyperlink-capable terminal");
  assert.doesNotMatch(raw, /\x1b\]8;[^\x07\x1b]*secret/u, "no hyperlink destination carries credentials");
  assert.doesNotMatch(raw, /\x1b\]8;[^\x07\x1b]*[<>]/u, "no hyperlink destination carries autolink delimiters");

  const screen = await parse(bytes);
  // Markdown link: the destination cells open the URL.
  const guide = rowOf(screen, "https://example.com/guide?a=1");
  const guideColumn = screen.rows[guide]!.indexOf("https://example.com/guide?a=1");
  for (const offset of [0, 10, "https://example.com/guide?a=1".length - 1]) {
    assert.equal(screen.linkAt(guide, guideColumn + offset), "https://example.com/guide?a=1");
  }
  assert.equal(screen.linkAt(guide, 0), undefined, "plain text opens nothing");
  // Bare URL (it wraps across two rows): every cell of both fragments opens the URL without delimiters.
  const bare = rowOf(screen, "<https://example.org/bare-");
  const bareStart = screen.rows[bare]!.indexOf("https://example.org/bare-");
  assert.equal(screen.linkAt(bare, bareStart), "https://example.org/bare-path");
  assert.equal(screen.linkAt(bare, bareStart + "https://example.org/bare-".length - 1), "https://example.org/bare-path");
  assert.equal(screen.linkAt(bare + 1, screen.rows[bare + 1]!.indexOf("path")), "https://example.org/bare-path");

  // The unsafe destination stays readable source with no hyperlink on any of its cells.
  const unsafe = rowOf(screen, "https://user:secret@example.com/x");
  for (let column = 0; column < 100; column += 1) assert.equal(screen.linkAt(unsafe, column), undefined);

  // The rest of the transcript feature on the same screen.
  assert.ok(screen.rows.some((line) => line.includes("Diagram (Mermaid, drawn as text):")));
  assert.ok(screen.rows.some((line) => line.includes("[Start] ──▶ [Finish]")));
  assert.ok(screen.rows.some((line) => /^\s*─ \+ √x/u.test(line)), "display math fraction and root");
  assert.ok(screen.rows.some((line) => line.includes("☑ checked item")) && screen.rows.some((line) => line.includes("☐ open item")));
});

test("a terminal that does not report hyperlink support receives no OSC 8 and the text stays readable", async () => {
  const bytes = capture("plain");
  assert.ok(!bytes.toString("latin1").includes("\x1b]8;"));
  const screen = await parse(bytes);
  rowOf(screen, "https://example.com/guide?a=1");
  rowOf(screen, "[Start] ──▶ [Finish]");
});

const graphicsFixture = resolve(testDirectory, "fixtures/tui-markdown-graphics-pty.ts");
const installedBrowser = [process.env.ORVLET_QUALIFY_BROWSER, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
  .find((candidate): candidate is string => Boolean(candidate) && existsSync(candidate!));
const builtTui = existsSync(resolve(repository, "apps/orvlet-cli/packages/tui/dist/index.js"));

// Qualifies the layout/PNG/projection pipeline with a real installed browser. The fixture starts the
// browser without the macOS Seatbelt wrapper, which makes Chromium abort at startup (see specs/tui.md).
test("real browser graphics: one diagram and one formula are drawn once, with no relaunch loop", { skip: !installedBrowser || !builtTui ? "needs an installed Chromium browser and `pnpm --filter @orvlet/tui build`" : false, timeout: 90_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "orvlet-graphics-log-"));
  const log = join(directory, "events.log");
  try {
    const bytes = capture("xtversion", graphicsFixture, 12, { ORVLET_FIXTURE_BROWSER: installedBrowser!, ORVLET_FIXTURE_LOG: log });
    const events = readFileSync(log, "utf8").split("\n").filter(Boolean);
    const okRenders = events.filter((line) => /^render (mermaid|display-math) .* -> ok /u.test(line));
    assert.equal(okRenders.filter((line) => line.startsWith("render mermaid")).length >= 1, true, events.join("\n"));
    assert.equal(okRenders.filter((line) => line.startsWith("render display-math")).length >= 1, true, events.join("\n"));
    assert.ok(events.filter((line) => line.startsWith("launch")).length <= 4, `bounded browser launches:\n${events.join("\n")}`);
    assert.ok(events.length < 24, `no render/cancel loop:\n${events.join("\n")}`);

    const screen = await parse(bytes);
    const joined = screen.rows.join("\n");
    assert.match(joined, /Mermaid source:/u, "original source stays visible and selectable");
    assert.match(joined, /Math source:/u);
    assert.doesNotMatch(joined, /Diagram \(Mermaid, drawn as text\)/u, "the finished layout replaced the text fallback");
    const sourceRow = rowOf(screen, "Mermaid source:");
    const inkRows = screen.rows.slice(0, sourceRow).filter((line) => /[:;!?|IJjl\]>(<}{+-]{20,}/u.test(line));
    assert.ok(inkRows.length >= 6, `projected cells fill the diagram area:\n${joined}`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
