import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  type SaveDialogOptions,
  type SaveDialogReturnValue,
} from "electron";
import { registerDesktopSaveFileIpcHandler } from "../../packages/desktop/src/main/desktopSaveFile.js";
import { readWebpChunks } from "../../packages/shared/src/animatedImageEncoders.js";

const directory = process.env.ORVLET_RECORDING_WEBP_DIRECTORY!;
assert.ok(directory && resolve(directory).startsWith("/"));
const mode = process.env.ORVLET_RECORDING_WEBP_PICKER;
assert.ok(mode === "native" || mode === "controlled");
app.setPath("userData", join(directory, "chromium"));
const exportsDirectory = join(directory, "exports");
let window: BrowserWindow;
let choices = 0;
const pickerObservations: Array<{ mode: string; canceled: boolean; withinFixture: boolean }> = [];
const originalPicker = dialog.showSaveDialog.bind(dialog);
// Only the isolated fixture controls location selection. Native mode still opens the real OS
// picker; controlled cancellation/failure results are labeled and never qualify that gate.
(
  dialog as unknown as { showSaveDialog: (...args: unknown[]) => Promise<SaveDialogReturnValue> }
).showSaveDialog = async (...args) => {
  const options = args.at(-1) as SaveDialogOptions;
  const suggestedName = basename(options.defaultPath ?? "");
  assert.match(suggestedName, /^terminal-recording-.*\.webp$/u);
  choices += 1;
  let result: SaveDialogReturnValue;
  if (mode === "native") {
    const nativeOptions = { ...options, defaultPath: join(exportsDirectory, suggestedName) };
    result =
      args.length === 2
        ? await originalPicker(args[0] as BrowserWindow, nativeOptions)
        : await originalPicker(nativeOptions);
  } else if (choices === 1) result = { canceled: true, filePath: "" };
  else
    result = {
      canceled: false,
      filePath: join(exportsDirectory, choices === 2 ? "absent-parent/export.webp" : suggestedName),
    };
  const withinFixture =
    !result.filePath || resolve(result.filePath).startsWith(`${resolve(exportsDirectory)}/`);
  pickerObservations.push({ mode, canceled: result.canceled, withinFixture });
  assert.ok(withinFixture, "choose an output path inside the printed fixture exports directory");
  return result;
};
registerDesktopSaveFileIpcHandler({ warn: () => {} });
ipcMain.handle("recording-webp:output", async () => {
  const chunks: Array<{ data: string; waitMs: number }> = [];
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(
      "/bin/zsh",
      [
        "-f",
        "-c",
        "printf '\\033[31mRED FRAME\\033[0m\\n'; sleep 0.2; printf '\\033[32mGREEN FRAME\\033[0m\\n'; sleep 0.2; printf 'COMPLETE FRAME\\n'",
      ],
      {
        cwd: directory,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: join(directory, "shell-home"),
          ZDOTDIR: join(directory, "shell-home"),
          TERM: "xterm-256color",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let previous = Date.now();
    let stderr = "";
    child.stdout.on("data", (data: Buffer) => {
      const now = Date.now();
      chunks.push({ data: data.toString("utf8"), waitMs: Math.max(0, now - previous) });
      previous = now;
    });
    child.stderr.on("data", (data: Buffer) => {
      stderr += data.toString("utf8");
    });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0 ? resolvePromise() : reject(new Error(`Fixture zsh failed ${code}: ${stderr}`)),
    );
  });
  assert.ok(chunks.length >= 2, "real local shell produces multiple timed output chunks");
  return chunks;
});
async function evaluate<T = unknown>(source: string): Promise<T> {
  return window.webContents.executeJavaScript(source, true) as Promise<T>;
}
async function until(check: () => Promise<boolean>, label: string, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
async function clickExpression(expression: string, label: string) {
  await until(
    () => evaluate<boolean>(`(() => {
      const element = ${expression};
      if (!element || element.disabled || element.getAttribute("aria-disabled") === "true" || element.hasAttribute("data-disabled")) return false;
      const bounds = element.getBoundingClientRect();
      return bounds.width > 0 && bounds.height > 0;
    })()`),
    label,
  );
  const point = await evaluate<{ x: number; y: number }>(`(() => {
    const element = ${expression};
    element.scrollIntoView({ block: "nearest", inline: "nearest" });
    const bounds = element.getBoundingClientRect();
    return { x: Math.round(bounds.left + bounds.width / 2), y: Math.round(bounds.top + bounds.height / 2) };
  })()`);
  assert.ok(Number.isInteger(point.x) && Number.isInteger(point.y));
  window.webContents.sendInputEvent({ type: "mouseMove", ...point });
  window.webContents.sendInputEvent({ type: "mouseDown", ...point, button: "left", clickCount: 1 });
  window.webContents.sendInputEvent({ type: "mouseUp", ...point, button: "left", clickCount: 1 });
}
async function click(selector: string) {
  await clickExpression(`document.querySelector(${JSON.stringify(selector)})`, selector);
}
async function clickText(selector: string, text: string) {
  const expression = `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(element => element.textContent.trim() === ${JSON.stringify(text)})`;
  await clickExpression(expression, text);
}
async function screenshot(name: string) {
  await writeFile(join(directory, `${name}.png`), (await window.webContents.capturePage()).toPNG());
}
async function main() {
  await mkdir(exportsDirectory, { recursive: true });
  await mkdir(join(directory, "shell-home"), { recursive: true });
  await app.whenReady();
  window = new BrowserWindow({
    show: true,
    width: 1100,
    height: 800,
    webPreferences: {
      preload: join(directory, "preload.js"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  const pageErrors: string[] = [];
  window.webContents.on("console-message", (_event, level, message) => {
    if (level === 3) pageErrors.push(message);
  });
  await window.loadFile(join(directory, "index.html"));
  window.show();
  window.focus();
  window.webContents.focus();
  await until(async () => window.isFocused(), "owned fixture window focus", 10_000);
  await click('button[title="Terminal tools"]');
  await clickText('[role="menuitem"]', "Record Terminal");
  await clickText("button", "Produce local terminal output");
  await until(
    () => evaluate<boolean>("window.recordingWebpAcceptance.outputCompleted"),
    "real local output in the recording",
  );
  await click('[data-testid="terminal-recording-stop"]');
  await clickText(
    '[data-testid="terminal-recording-export"] [role="radio"]',
    "WebPSmaller animated image.",
  );
  await screenshot("webp-export-ready");
  if (mode === "controlled") {
    await clickText('[data-testid="terminal-recording-export"] button', "Save…");
    await until(
      async () =>
        choices === 1 &&
        (await evaluate<boolean>(
          "!!document.querySelector('[data-testid=terminal-recording-export]') && !document.querySelector('[data-testid=terminal-recording-export] [role=status]')",
        )),
      "picker cancellation retains recording",
    );
    assert.equal(choices, 1);
    assert.equal(
      await evaluate("window.recordingWebpAcceptance.pendingSession()"),
      "row-1262-chromium",
    );
    await screenshot("webp-picker-canceled");
    await clickText('[data-testid="terminal-recording-export"] button', "Save…");
    await until(
      () =>
        evaluate<boolean>(
          "document.querySelector('#orvlet-toast-host')?.textContent.includes('could not be saved')",
        ),
      "real production write failure",
    );
    assert.equal(choices, 2);
    assert.equal(
      await evaluate("window.recordingWebpAcceptance.pendingSession()"),
      "row-1262-chromium",
    );
    assert.equal(
      await evaluate(
        "!!document.querySelector('[data-testid=terminal-recording-export] [role=status]')",
      ),
      false,
    );
    await screenshot("webp-write-failed");
  }
  await clickText('[data-testid="terminal-recording-export"] button', "Save…");
  await until(
    () =>
      evaluate<boolean>(
        "document.querySelector('#orvlet-toast-host')?.textContent.includes('Saved to') && !document.querySelector('[data-testid=terminal-recording-export]')",
      ),
    "completed export after file write",
    mode === "native" ? 180_000 : 30_000,
  );
  assert.equal(await evaluate("window.recordingWebpAcceptance.pendingSession()"), null);
  const stills = await evaluate<
    Array<{ mimeType: string; width: number; height: number; bytes: number; sha256: string }>
  >("window.recordingWebpAcceptance.stills");
  assert.ok(
    stills.length >= 2 && new Set(stills.map((frame) => frame.sha256)).size >= 2,
    "distinct still images came from the unmodified Chromium encoder",
  );
  assert.ok(stills.every((frame) => frame.mimeType === "image/webp" && frame.bytes > 0));
  const { readdir } = await import("node:fs/promises");
  const saved = (await readdir(exportsDirectory)).filter((name) =>
    /^terminal-recording-.*\.webp$/u.test(name),
  );
  assert.equal(saved.length, 1);
  const savedPath = join(exportsDirectory, saved[0]!);
  const bytes = await readFile(savedPath);
  const chunks = readWebpChunks(bytes);
  const frames = chunks.filter((chunk) => chunk.fourcc === "ANMF");
  assert.ok(frames.length >= 2);
  const info = execFileSync("webpmux", ["-info", savedPath], { encoding: "utf8" });
  assert.match(info, new RegExp(`Number of frames: ${frames.length}\\b`, "u"));
  assert.match(info, new RegExp(`Canvas size: ${stills[0]!.width} x ${stills[0]!.height}\\b`, "u"));
  const decodedHashes: string[] = [];
  for (let index = 1; index <= frames.length; index += 1) {
    const framePath = join(directory, `decoded-frame-${index}.webp`);
    const ppmPath = join(directory, `decoded-frame-${index}.ppm`);
    execFileSync("webpmux", ["-get", "frame", String(index), savedPath, "-o", framePath], {
      stdio: "ignore",
    });
    execFileSync("dwebp", ["-quiet", "-ppm", framePath, "-o", ppmPath], { stdio: "ignore" });
    decodedHashes.push(
      createHash("sha256")
        .update(await readFile(ppmPath))
        .digest("hex"),
    );
  }
  assert.ok(
    new Set(decodedHashes).size >= 2,
    "external decoder recovers distinct exported frame pixels",
  );
  assert.equal(pageErrors.length, 0, pageErrors.join("\n"));
  await screenshot("webp-export-complete");
  await writeFile(
    join(directory, "receipt.json"),
    JSON.stringify(
      {
        verified: true,
        pickerMode: mode,
        actualNativePickerCompleted: mode === "native",
        controlledPickerCancellationAndWriteFailure: mode === "controlled",
        versions: process.versions,
        pickerObservations,
        chromiumStills: stills,
        animationFrames: frames.length,
        decodedHashes,
        webpmuxInfo: info,
        output: {
          path: savedPath,
          bytes: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
        scope:
          "Actual production recorder, xterm, export UI, Chromium canvas encoder and desktop save-file IPC/file write in an isolated Electron fixture. Local zsh output uses a pipe; no new PTY or full packaged-app acceptance is claimed. Controlled picker choices never qualify native picker completion.",
      },
      null,
      2,
    ) + "\n",
  );
}
main()
  .then(() => {
    window?.destroy();
    app.exit(0);
  })
  .catch(async (error) => {
    console.error(error);
    if (window && !window.isDestroyed()) await screenshot("webp-failure").catch(() => {});
    await writeFile(
      join(directory, "failure.json"),
      JSON.stringify(
        { verified: false, pickerMode: mode, choices, pickerObservations, error: String(error) },
        null,
        2,
      ) + "\n",
    );
    window?.destroy();
    app.exit(1);
  });
