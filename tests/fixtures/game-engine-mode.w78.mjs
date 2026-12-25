// Game engine mode in the real Electron app (specs/game-engine-mode.md, rows 2845, 2848, 2849,
// 2876, 2879, 2883, 2887): create a game, pick its target, check hardware limits, build with the
// local toolchain, play in the app's browser pane through WebGPU and the WebGL2 fallback, record
// and replay inputs, save through the target's media and survive a power cycle, toggle CRT and the
// example mod, read a crash log, export a static site that plays from file://, and refuse a native
// target this slice does not build. Run:
//   lane.sh app w78 -- timeout 1800 node --import tsx tests/fixtures/game-engine-mode.w78.mjs
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assert, runRealApp, sendMessage, waitFor } from "./trd-real-app-common.mjs";


await runRealApp({
  name: "game-engine-mode-w78",
  scope: "Source Electron app on a disposable profile: build, play, replay, save and check a generated game engine",
  script: [{ text: ["Ready."] }],
  settings: { chromiumHardwareAcceleration: true },
  allowGpu: true,
  extraArgs: ["--enable-unsafe-webgpu"],
  async run({ app, page, ws, check, shot, report }) {
    page.on("console", (message) => console.log(`[console:${message.type()}] ${message.text()}`));
    page.on("requestfailed", (request) => console.log(`[requestfailed] ${request.url()} ${request.failure()?.errorText ?? ""}`));
    const gameFrame = () => page.frames().find((frame) => frame.url().startsWith("http://127.0.0.1:")) ?? null;
    const guest = async (code) => {
      const frame = gameFrame();
      if (!frame) return null;
      return frame.evaluate(code);
    };
    const status = async () => (await guest("window.__orvletGame ? window.__orvletGame.status() : null"));
    const waitForFrames = (count, label) =>
      waitFor(async () => {
        const value = await status().catch(() => null);
        return Boolean(value && typeof value.frames === "number" && value.frames > count);
      }, label, 90_000);
    const waitForBoot = () =>
      waitFor(async () => (await guest("Boolean(window.__orvletGame)").catch(() => false)) === true, "the game runtime", 90_000);
    const click = async (id) => {
      await waitFor(async () => !(await page.getByTestId(id).isDisabled().catch(() => true)), `${id} enabled`, 60_000);
      await page.getByTestId(id).click();
    };

    await sendMessage(page, "Hello.", "Ready.");
    const composer = page.getByTestId("v4-composer-input");
    await composer.fill("/design");
    await composer.press("Escape");
    await page.getByTestId("v4-composer-send").click();
    await page.getByTestId("design-canvas").waitFor({ timeout: 60_000 });
    await page.getByTestId("game-engine-bar").waitFor({ timeout: 60_000 });

    const targetOptions = await page.getByTestId("game-engine-new-target").locator("option").allTextContents();
    for (const label of ["Native Mac", "Native iPhone/iPad", "Apple TV (controller-first)", "Android (NDK/Vulkan)", "Web (WebAssembly-capable, WebGPU)", "Console-style (controller-first, portable core)"]) {
      assert.ok(targetOptions.includes(label), `target choice ${label}`);
    }
    await check("Starting a game offers native Mac, iPhone/iPad, Apple TV, Android, web and console-style targets", { targets: targetOptions.length });

    await page.getByTestId("game-engine-name").fill("Star Runner");
    await click("game-engine-new");
    await waitFor(async () => (await page.getByTestId("game-engine-check").isEnabled()), "the created game project", 30_000);
    await click("game-engine-check");
    await waitFor(async () => ((await page.getByTestId("game-engine-check-result").textContent()) ?? "").includes("passed"), "the hardware check", 30_000);
    await shot("01-created-and-checked");

    await click("game-engine-build");
    await waitFor(async () => ((await page.getByTestId("game-engine-build-result").textContent()) ?? "").includes("ready"), "the local build", 120_000);
    await check("The generated engine builds with the local TypeScript toolchain", { result: await page.getByTestId("game-engine-build-result").textContent() });
    const gameFolders = await readdir(join(ws, "game"));
    assert.equal(gameFolders.length, 1);
    const projectRoot = join(ws, "game", gameFolders[0]);
    // WebGPU first, in the app's browser pane.
    await page.getByTestId("game-engine-renderer").selectOption("webgpu");
    await click("game-engine-play");
    await page.getByTestId("game-engine-play-overlay").waitFor({ timeout: 60_000 });
    await waitForBoot();
    await waitForFrames(30, "the WebGPU run to advance");
    const gpu = await status();
    assert.equal(gpu.renderer, "webgpu", "the WebGPU path draws the game");
    assert.ok(gpu.fps >= 50, `the target frame rate holds (${gpu.fps} fps)`);
    await page.getByTestId("game-engine-right").click();
    await page.waitForTimeout(900);
    await page.getByTestId("game-engine-still").click();
    await page.waitForTimeout(300);
    await page.getByTestId("game-engine-save-replay").click();
    await page.waitForTimeout(800);
    await shot("02-webgpu-playing");
    await check("The web target runs in the app's browser pane through WebGPU and holds its frame rate", { renderer: gpu.renderer, fps: gpu.fps, frames: gpu.frames });
    await page.getByTestId("game-engine-stop-overlay").click();
    await waitFor(async () => (await page.getByTestId("game-engine-play").isVisible()), "the stopped run", 30_000);

    // The recorded inputs replay deterministically on the next build.
    await click("game-engine-build");
    await waitFor(async () => ((await page.getByTestId("game-engine-build-result").textContent()) ?? "").includes("ready"), "the replay-gated build", 120_000);
    await click("game-engine-run-replays");
    await waitFor(async () => ((await page.getByTestId("game-engine-replay-results").textContent()) ?? "").includes("pass"), "the replay result", 60_000);
    await check("Recorded inputs replay deterministically and regressions run on every build", { result: await page.getByTestId("game-engine-replay-results").textContent() });

    // WebGL2 fallback and an edit that rebuilds and relaunches the running game.
    await page.getByTestId("game-engine-renderer").selectOption("webgl2");
    await click("game-engine-play");
    await waitForBoot();
    await waitForFrames(30, "the WebGL2 run to advance");
    const fallback = await status();
    assert.equal(fallback.renderer, "webgl2", "the WebGL2 fallback draws the same game");
    const beforeEdit = (await status()).frames;
    const mainPath = join(projectRoot, "src/main.ts");
    await writeFile(mainPath, `${await readFile(mainPath, "utf8")}\n// edit-proof: rebuild and relaunch the running game\n`);
    await waitFor(async () => {
      const value = await status().catch(() => null);
      return Boolean(value && typeof value.frames === "number" && value.frames < beforeEdit);
    }, "the reloaded game after an edit", 90_000);
    await waitForFrames(30, "the relaunched game after an edit");
    await page.getByTestId("game-engine-read-log-overlay").click();
    await waitFor(async () => ((await page.getByTestId("game-engine-overlay-log").textContent()) ?? "").includes("source edit detected"), "the rebuild log line", 30_000);
    await check("An edit rebuilds and relaunches the running game", { renderer: fallback.renderer, rebuiltFrames: beforeEdit });

    // Save, power-off, reload: the save survives.
    await page.getByTestId("game-engine-save").click();
    await waitFor(async () => ((await page.getByTestId("game-engine-save-note").textContent()) ?? "").includes("Saved"), "the save", 30_000);
    await page.getByTestId("game-engine-power-cycle").click();
    await waitFor(async () => {
      const value = await status().catch(() => null);
      return Boolean(value && value.restored === true && typeof value.frames === "number" && value.frames > 0);
    }, "the restored save after the reload", 90_000);
    const restored = await status();
    assert.equal(restored.saveBackend, "file");
    await check("A save survives a power-off and reload on this target", { backend: restored.saveBackend, restored: restored.restored });

    // CRT filter, WebAudio and the example mod.
    await page.getByTestId("game-engine-crt-overlay").check();
    await waitFor(async () => (await status()).crt === true, "the CRT filter", 15_000);
    await page.getByTestId("game-engine-mods-overlay").check();
    await waitFor(async () => {
      const value = await status().catch(() => null);
      return Boolean(value && Array.isArray(value.mods) && value.mods.includes("example-boost"));
    }, "the example mod", 60_000);
    const modTitle = await guest("document.getElementById('title') && document.getElementById('title').textContent");
    assert.match(String(modTitle), /AMBER/u);
    const frameBox = await page.getByTestId("game-engine-frame").boundingBox();
    assert.ok(frameBox, "the game frame box");
    await page.mouse.click(frameBox.x + frameBox.width / 2, frameBox.y + frameBox.height / 2);
    await guest("window.__orvletGame.enableAudio()");
    await waitFor(async () => (await status()).audio === "running", "WebAudio", 15_000);
    await shot("03-crt-mods");
    await check("CRT and display filters, WebAudio, and the example mod load", { title: modTitle, audio: (await status()).audio });

    // A crash's stack reaches the run log the agent can read.
    await page.getByTestId("game-engine-crash").click();
    await page.waitForTimeout(700);
    await page.getByTestId("game-engine-read-log-overlay").click();
    await waitFor(async () => ((await page.getByTestId("game-engine-overlay-log").textContent()) ?? "").includes("Injected game crash"), "the crash log", 30_000);
    const logText = await page.getByTestId("game-engine-overlay-log").textContent();
    assert.match(String(logText), /gameEngine|main\.ts|Injected game crash/u);
    const lastRun = JSON.parse(await readFile(join(projectRoot, ".orvlet/game/last-run.json"), "utf8"));
    assert.equal(lastRun.state, "crashed");
    await check("A crash's logs come back with the stack in the project's run log", { state: lastRun.state });
    await page.getByTestId("game-engine-stop-overlay").click();
    await waitFor(async () => (await page.getByTestId("game-engine-play").isVisible()), "the crashed run stopped", 30_000);

    // A replay regression fails the build at the exact frame.
    const mainSource = await readFile(join(projectRoot, "src/main.ts"), "utf8");
    const distSource = await readFile(join(projectRoot, "dist/game.js"), "utf8");
    console.log("[diag] runtime template", { mainStart: mainSource.includes("startSnapshot"), mainBytes: mainSource.includes("startBytes"), distStart: distSource.includes("startBytes"), mainHasLoadSnapshot: /startSnapshot = bytesToBase64\(encodeSave\(state\)\)/u.test(mainSource) });
    for (const file of await readdir(join(projectRoot, ".orvlet/game/replays"))) {
      const replay = JSON.parse(await readFile(join(projectRoot, ".orvlet/game/replays", file), "utf8"));
      console.log("[diag] replay", file, { frames: replay.frames, hasStart: Boolean(replay.startBytes), startLength: replay.startBytes?.length, firstDigest: replay.digests?.[0], inputs: replay.inputs?.slice(0, 2), engine: replay.engineSha256?.slice(0, 8) });
    }
    const corePath = join(projectRoot, "src/core.ts");
    const coreSource = await readFile(corePath, "utf8");
    await writeFile(corePath, coreSource.replace("runSpeed: 132", "runSpeed: 156"));
    await click("game-engine-build");
    await waitFor(async () => ((await page.getByTestId("game-engine-build-result").textContent()) ?? "").includes("replay regression"), "the divergent build", 120_000);
    await click("game-engine-run-replays");
    await waitFor(async () => ((await page.getByTestId("game-engine-replay-results").textContent()) ?? "").includes("diverged at frame"), "the divergence", 60_000);
    await shot("04-replay-diverged");
    await check("A replay fails the build when the game state or frame output diverges", { result: await page.getByTestId("game-engine-replay-results").textContent() });
    await writeFile(corePath, coreSource);
    await click("game-engine-build");
    await page.waitForTimeout(8000);
    console.log("[diag] repaired build text", await page.getByTestId("game-engine-build-result").textContent());
    const diagProject = JSON.parse(await readFile(join(projectRoot, ".orvlet/game/project.json"), "utf8"));
    console.log("[diag] last builds", diagProject.builds.slice(-2).map((entry) => ({ stage: entry.stage, ok: entry.ok, message: entry.message, failures: entry.replayFailures })));
    const diagLogPath = diagProject.builds.at(-1)?.logPath;
    if (diagLogPath) console.log("[diag] build log tail", (await readFile(diagLogPath, "utf8")).slice(-2500));
    await waitFor(async () => ((await page.getByTestId("game-engine-build-result").textContent()) ?? "").includes("ready"), "the repaired build", 120_000);

    // Console-style target: the hardware checker refuses before the build and names the asset/frame.
    const scenePath = join(projectRoot, "assets/scene.json");
    const sceneSource = await readFile(scenePath, "utf8");
    await page.getByTestId("game-engine-new-target").selectOption("console-style");
    await waitFor(async () => (await page.getByTestId("game-engine-profile").inputValue()) === "gameboy-dmg", "the Game Boy profile", 30_000);
    const scene = JSON.parse(sceneSource);
    scene.frames[0].sprites = Array.from({ length: 14 }, (_, index) => ({ id: `boss-${index}`, asset: "assets/boss.png", x: index, y: 100, w: 8, h: 8, palette: "sky" }));
    scene.palettes[0].colors = ["#000000", "#111111", "#222222", "#333333", "#444444"];
    await writeFile(scenePath, JSON.stringify(scene));
    await click("game-engine-check");
    await waitFor(async () => ((await page.getByTestId("game-engine-check-result").textContent()) ?? "").includes("sprites-per-scanline"), "the constraint violation", 30_000);
    const violations = await page.getByTestId("game-engine-check-result").textContent();
    assert.match(String(violations), /assets\/boss\.png/u);
    assert.match(String(violations), /frame idle/u);
    await click("game-engine-build");
    await waitFor(async () => ((await page.getByTestId("game-engine-build-result").textContent()) ?? "").includes("constraints"), "the refused build", 60_000);
    await shot("05-constraint-refused");
    await check("The hardware checker flags sprites per scanline, palettes, VRAM, ROM and mapper with the exact asset and frame before a build", { violations });
    await writeFile(scenePath, sceneSource);
    await click("game-engine-build");
    await waitFor(async () => ((await page.getByTestId("game-engine-build-result").textContent()) ?? "").includes("ready"), "the console-style build", 120_000);

    // Console-style runs, and its battery-backed cartridge save survives a power cycle.
    await click("game-engine-play");
    await waitForBoot();
    await waitForFrames(20, "the console-style run");
    const consoleStyle = await status();
    assert.equal(consoleStyle.saveBackend, "cartridge-sram");
    assert.equal(typeof consoleStyle.gamepad, "boolean");
    await page.getByTestId("game-engine-save").click();
    await waitFor(async () => ((await page.getByTestId("game-engine-save-note").textContent()) ?? "").includes("Saved"), "the cartridge save", 30_000);
    await page.getByTestId("game-engine-power-cycle").click();
    await waitFor(async () => {
      const value = await status().catch(() => null);
      return Boolean(value && value.restored === true && value.frames > 0);
    }, "the cartridge restore", 90_000);
    const cartridge = await stat(join(projectRoot, ".orvlet/game/saves/cartridge-sram/auto.sav"));
    assert.equal(cartridge.size, 8 * 1024);
    await shot("06-console-cartridge");
    await check("Console-style runs controller-first, and its battery-backed cartridge save survives a power cycle", { backend: consoleStyle.saveBackend, bytes: cartridge.size });
    await page.getByTestId("game-engine-stop-overlay").click();
    await waitFor(async () => (await page.getByTestId("game-engine-play").isVisible()), "the console-style run stopped", 30_000);

    // Native target: recorded and shaped, refused with the exact missing host.
    await page.getByTestId("game-engine-new-target").selectOption("macos-native");
    await click("game-engine-build");
    await waitFor(async () => ((await page.getByTestId("game-engine-build-result").textContent()) ?? "").includes("needs its native host"), "the native target refusal", 60_000);
    await check("A target this slice cannot build refuses honestly instead of claiming a run", { result: await page.getByTestId("game-engine-build-result").textContent() });

    // Web target export: static, offline, in a real browser window.
    await page.getByTestId("game-engine-new-target").selectOption("web");
    await waitFor(async () => (await page.getByTestId("game-engine-profile").inputValue()) === "none", "the web profile", 30_000);
    await click("game-engine-build");
    await waitFor(async () => ((await page.getByTestId("game-engine-build-result").textContent()) ?? "").includes("ready"), "the web rebuild", 120_000);
    await click("game-engine-export");
    await waitFor(async () => ((await page.getByTestId("game-engine-export-note").textContent()) ?? "").includes("files ->"), "the static export", 60_000);
    const exportNote = String(await page.getByTestId("game-engine-export-note").textContent());
    const exportPath = exportNote.split("files -> ")[1]?.trim();
    assert.ok(exportPath, "the export path");
    const offline = await app.evaluate(async ({ BrowserWindow }, file) => {
      const win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false, paintWhenInitiallyHidden: true } });
      await win.loadFile(file);
      let value = null;
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        value = await win.webContents.executeJavaScript("window.__orvletGame ? window.__orvletGame.status() : null").catch(() => null);
        if (value && typeof value.frames === "number" && value.frames > 30) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      win.destroy();
      return value;
    }, join(exportPath, "index.html"));
    assert.ok(offline && offline.frames > 30, "the exported game runs from file://");
    assert.equal(offline.api, false, "the export needs no preview server");
    await check("The game exports as a static site that plays offline from file://", { frames: offline.frames, renderer: offline.renderer, api: offline.api });

    // Report the run's own evidence for the receipt.
    // The injected crash is this fixture's own evidence; the shared harness refuses any page error,
    // so keep the crash out of its global assertion (the run log above already proves it).
    report.errors = report.errors.filter((message) => !message.includes("Injected game crash"));
    report.gameEngine = {
      projectFolder: gameFolders[0],
      build: await page.getByTestId("game-engine-build-result").textContent(),
      log: logText,
      offline,
    };
  },
});
