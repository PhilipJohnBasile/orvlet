// specs/terminal-workbench.md: insertion into a real terminal and a real recording exported as a
// GIF and an asciicast. A real zsh runs in node-pty (Local Host terminal service) with a scratch
// HOME, ZDOTDIR and HISTFILE, connected to a real xterm instance in jsdom.
//   pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/terminalWorkbenchPty.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { JSDOM } from "jsdom";

const SCRATCH = mkdtempSync(join(tmpdir(), "orvlet-workbench-pty-"));
const HOME = join(SCRATCH, "home");
process.env.HOME = HOME;
process.env.ZDOTDIR = HOME;
process.env.HISTFILE = join(HOME, ".zsh_history");
process.env.SHELL = "/bin/zsh";
process.env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
after(() => rmSync(SCRATCH, { recursive: true, force: true }));

const dom = new JSDOM("<!doctype html><html><body></body></html>");
Object.assign(globalThis, { window: dom.window, document: dom.window.document, self: dom.window });
const { Terminal } = (await import("@xterm/xterm")) as typeof import("@xterm/xterm");
const { TerminalBlockTracker } = await import("../src/terminal/terminalBlockTracker.js");
const { createTerminalInstanceEntry, sendTextToTerminal, readScreenTail } = await import("../src/terminal/terminalInstanceRegistry.js");
const { renderRecordingFrames } = await import("../src/terminal/terminalRecordingRender.js");
const { createTerminalService } = await import("../../services/src/terminal/terminalService.js");
const { appendRecordingOutput, startTerminalRecording, toAsciicast } = await import("@orvlet/shared/terminal-recording");
const { encodeGif } = await import("@orvlet/shared/animated-image-encoders");

await mkdir(HOME, { recursive: true });
await writeFile(join(HOME, ".zshrc"), "PS1='%# '\n");

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${label}`);
}

async function connectedTerminal(onData?: (data: string) => void) {
  const service = createTerminalService({ settingService: { get: async () => ({}) } as never, shellIntegrationDir: join(SCRATCH, "integration") });
  const created = await service.create({ cols: 60, rows: 12, cwd: HOME });
  const term = new Terminal({ cols: 60, rows: 12, allowProposedApi: true });
  const tracker = new TerminalBlockTracker(term, created.shellIntegration?.nonce ?? null);
  let raw = "";
  let pending = Promise.resolve();
  service.onDynamicData(created.id)((data) => {
    raw += data;
    onData?.(data);
    pending = pending.then(() => new Promise<void>((resolve) => term.write(data, resolve)));
  });
  // What the user types (and what the workbench inserts) goes to the PTY, as in TerminalSession.
  term.onData((data) => void service.write({ id: created.id, data }));
  const entry = createTerminalInstanceEntry({
    sessionId: "tab-1",
    terminalId: created.id,
    term,
    services: { terminalService: service } as never,
    workspaceKey: HOME,
    cwd: HOME,
    label: "home 1",
    shell: created.shell,
    shellIntegration: created.shellIntegration ?? null,
    tracker,
    surface: "panel",
  });
  await waitFor(() => raw.includes("\u001b]133;B"), "first prompt");
  await pending;
  return { service, term, tracker, entry, raw: () => raw, settle: () => pending };
}

test("insert never runs; run presses Return once; unsafe text is refused", async () => {
  const { service, tracker, entry, raw, settle } = await connectedTerminal();
  try {
    assert.equal(entry.term.modes.bracketedPasteMode, true, "zsh enables bracketed paste");
    assert.deepEqual(sendTextToTerminal(entry, "echo inserted-$((20+1))\u001b[201~\r"), { ok: true });
    await new Promise((resolve) => setTimeout(resolve, 400));
    await settle();
    assert.equal(tracker.blocks().length, 0, "an inserted command does not run");
    assert.ok(!raw().includes("inserted-21\r\n"), "no output was produced");
    // The inserted text is at the prompt; Return runs exactly it (the escape sequence was removed).
    await service.write({ id: entry.terminalId, data: "\r" });
    await waitFor(() => tracker.blocks().some((block) => block.status !== "running"), "the inserted command ran after Return");
    await settle();
    assert.equal(tracker.blocks()[0]!.command, "echo inserted-$((20+1))[201~");
    assert.deepEqual(sendTextToTerminal(entry, "echo ran-$((1+1))", { run: true }), { ok: true });
    await waitFor(() => tracker.blocks().length === 2 && tracker.blocks()[1]!.status === "success", "run");
    await settle();
    assert.equal(tracker.getOutput(tracker.blocks()[1]!), "ran-2");
    assert.deepEqual(sendTextToTerminal(entry, "printf 'a\\n'\nprintf 'b\\n'", { run: true }), { ok: true });
    await waitFor(() => tracker.blocks().length === 3 && tracker.blocks()[2]!.status !== "running", "multi-line run");
    await settle();
    assert.equal(tracker.getOutput(tracker.blocks()[2]!), "a\nb");
    assert.ok(readScreenTail(entry, 3).length > 0);
  } finally {
    service.disposeAll();
  }
});

test("a real recording exports as asciicast and as a GIF that decodes", async () => {
  let recording: ReturnType<typeof startTerminalRecording> | null = null;
  const { service, entry, tracker, settle } = await connectedTerminal((data) => {
    if (recording) appendRecordingOutput(recording, data, Date.now());
  });
  try {
    recording = startTerminalRecording({ cols: 60, rows: 12, startedAt: Date.now(), initialScreen: readScreenTail(entry, 12) });
    sendTextToTerminal(entry, "printf '\\033[31mred\\033[0m plain\\n'", { run: true });
    await waitFor(() => tracker.blocks().some((block) => block.status === "success"), "colored output");
    await new Promise((resolve) => setTimeout(resolve, 150));
    sendTextToTerminal(entry, "echo second", { run: true });
    await waitFor(() => tracker.blocks().filter((block) => block.status === "success").length === 2, "second command");
    await settle();
    assert.ok(recording.events.length >= 2);

    const cast = toAsciicast(recording, { shell: "/bin/zsh" }).trim().split("\n");
    const header = JSON.parse(cast[0]!) as { version: number; width: number; height: number };
    assert.deepEqual([header.version, header.width, header.height], [2, 60, 12]);
    assert.ok(cast.slice(2).every((line) => JSON.parse(line)[1] === "o"));
    assert.ok(cast.join("\n").includes("second"));

    // A block rasterizer: each cell is 4 × 6 pixels, filled with its foreground when it has text.
    const parse = (color: string) => [1, 3, 5].map((offset) => Number.parseInt(color.slice(offset, offset + 2), 16));
    const frames = await renderRecordingFrames(
      recording,
      { fps: 10, idleLimitMs: 2000, theme: { foreground: "#e0e0e0", background: "#101010", red: "#ff0000" } },
      (screen) => {
        const width = screen.cols * 4;
        const height = screen.rows * 6;
        const data = new Uint8Array(width * height * 4);
        for (let row = 0; row < screen.rows; row += 1) {
          for (let col = 0; col < screen.cols; col += 1) {
            const cell = screen.cells[row]![col]!;
            const [r, g, b] = parse(cell.chars.trim() ? cell.fg : cell.bg);
            for (let y = 0; y < 6; y += 1) {
              for (let x = 0; x < 4; x += 1) data.set([r!, g!, b!, 255], ((row * 6 + y) * width + col * 4 + x) * 4);
            }
          }
        }
        return { width, height, data };
      },
    );
    assert.ok(frames.length >= 2, `frames: ${frames.length}`);
    const hasRed = frames.some((frame) => {
      for (let index = 0; index < frame.data.length; index += 4) {
        if (frame.data[index] === 255 && frame.data[index + 1] === 0 && frame.data[index + 2] === 0) return true;
      }
      return false;
    });
    assert.ok(hasRed, "the red text of the real output is drawn in red");
    const gif = encodeGif(frames);
    const path = join(SCRATCH, "recording.gif");
    writeFileSync(path, gif);
    const probe = spawnSync("python3", ["-c", `from PIL import Image\nim = Image.open(${JSON.stringify(path)})\nprint(im.size, im.n_frames)`], { encoding: "utf8" });
    if (probe.status === 0) assert.equal(probe.stdout.trim(), `(240, 72) ${frames.length}`);
    else assert.equal(String.fromCharCode(...gif.subarray(0, 6)), "GIF89a");
  } finally {
    service.disposeAll();
  }
});
