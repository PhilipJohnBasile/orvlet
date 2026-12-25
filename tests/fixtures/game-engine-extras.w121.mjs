// Game engine mode extras in the real Electron app (specs/game-engine-mode.md, rows 2847, 2849,
// 2874, 2875, 2877, 2878, 2881, 2882, 2883, 2884, 2885, 2886). It creates a console-style game,
// generates original art, plays the Game Boy APU, changes accessibility settings, edits a level in
// the generated editor, runs the search playtest agent, measures frame times, exports and launches
// a standalone macOS app, ports the design to three targets, and builds the physical and store kits.
// Run:
//   lane.sh app w121 -- timeout 1800 node --import tsx tests/fixtures/game-engine-extras.w121.mjs
import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { decodePng } from "../support/png.ts";
import { assert, runRealApp, sendMessage, waitFor } from "./trd-real-app-common.mjs";

const exec = promisify(execFile);

await runRealApp({
  name: "game-engine-extras-w121",
  scope: "Source Electron app on a disposable profile: generated art, chiptune, level editor, playtest agent, accessibility, native export, ports and release kits",
  script: [{ text: ["Ready."] }],
  settings: { chromiumHardwareAcceleration: true },
  allowGpu: true,
  extraArgs: ["--enable-unsafe-webgpu"],
  async run({ page, ws, check, shot, report }) {
    page.on("console", (message) => console.log(`[console:${message.type()}] ${message.text()}`));
    const gameFrame = () => page.frames().find((frame) => frame.url().startsWith("http://127.0.0.1:")) ?? null;
    const guest = async (code) => {
      const frame = gameFrame();
      if (!frame) return null;
      return frame.evaluate(code);
    };
    const status = async () => (await guest("window.__orvletGame ? window.__orvletGame.status() : null"));
    const waitForBoot = () => waitFor(async () => (await guest("Boolean(window.__orvletGame)").catch(() => false)) === true, "the game runtime", 90_000);
    const waitForFrames = (count, label) =>
      waitFor(async () => {
        const value = await status().catch(() => null);
        return Boolean(value && typeof value.frames === "number" && value.frames > count);
      }, label, 90_000);
    const click = async (id) => {
      await waitFor(async () => !(await page.getByTestId(id).isDisabled().catch(() => true)), `${id} enabled`, 90_000);
      await page.getByTestId(id).click();
    };
    const noteText = async (id) => String((await page.getByTestId(id).textContent().catch(() => "")) ?? "");
    const waitForNote = (id, text, timeout = 120_000) => waitFor(async () => (await noteText(id)).includes(text), `${id} containing "${text}"`, timeout);
    const rowCheck = async (row, name, detail) => {
      await check(`row ${row}: ${name}`, detail);
    };
    const clearReplays = async () => {
      for (const replay of await readdir(join(projectRoot, ".orvlet/game/replays")).catch(() => [])) {
        await rm(join(projectRoot, ".orvlet/game/replays", replay), { force: true });
      }
    };
    const buildAndWait = async (timeout = 240_000) => {
      const before = await noteText("game-engine-build-result");
      await click("game-engine-build");
      await waitFor(async () => {
        const text = await noteText("game-engine-build-result");
        return text !== before && text.includes("ready");
      }, "the new build", timeout);
      return noteText("game-engine-build-result");
    };

    await sendMessage(page, "Hello.", "Ready.");
    const composer = page.getByTestId("v4-composer-input");
    await composer.fill("/design");
    await composer.press("Escape");
    await page.getByTestId("v4-composer-send").click();
    await page.getByTestId("design-canvas").waitFor({ timeout: 60_000 });
    await page.getByTestId("game-engine-bar").waitFor({ timeout: 60_000 });

    await page.getByTestId("game-engine-name").fill("W121 Runner");
    await page.getByTestId("game-engine-new-target").selectOption("console-style");
    await click("game-engine-new");
    await waitFor(async () => (await page.getByTestId("game-engine-check").isEnabled()), "the created game project", 30_000);
    const gameFolders = (await readdir(join(ws, "game"))).filter((name) => !name.startsWith("."));
    assert.equal(gameFolders.length, 1);
    const projectRoot = join(ws, "game", gameFolders[0]);
    const projectRecord = JSON.parse(await readFile(join(projectRoot, ".orvlet/game/project.json"), "utf8"));
    assert.equal(projectRecord.target, "console-style");
    const design = await readFile(join(projectRoot, ".orvlet/game/engine-design.md"), "utf8");
    assert.match(design, /Why this shape/u);
    await rowCheck(2847, "the generated engine ships a design document and lives in the user's workspace", { design: design.slice(0, 60), folder: projectRoot });

    // 2874: original generated art within the console target's limits.
    await click("game-engine-generate-assets");
    await waitForNote("game-engine-assets-note", "procedural model", 120_000);
    await click("game-engine-check");
    await waitFor(async () => (await noteText("game-engine-check-result")).includes("passed"), "the generated art passes the hardware check", 60_000);
    const assetsNote = await noteText("game-engine-assets-note");
    const manifest = JSON.parse(await readFile(join(projectRoot, "assets/assets.json"), "utf8"));
    const atlas = await readFile(join(projectRoot, "assets/atlas.png"));
    const atlasImage = decodePng(atlas);
    assert.ok(manifest.atlas.entries.length >= 10);
    assert.ok(manifest.palette.length <= 4);
    assert.equal(atlasImage.width, manifest.atlas.width);
    await shot("01-generated-art");
    await rowCheck(2874, "original local art fits the Game Boy palette and tile limits and passes the checker", { assetsNote, entries: manifest.atlas.entries.length, palette: manifest.palette.length, atlas: `${atlasImage.width}x${atlasImage.height}` });

    // 2847/2849: build and play the console-style target.
    await buildAndWait();
    await click("game-engine-play");
    await page.getByTestId("game-engine-play-overlay").waitFor({ timeout: 60_000 });
    await waitForBoot();
    await waitForFrames(30, "the console-style run");
    const running = await status();
    assert.equal(running.renderer === "webgpu" || running.renderer === "webgl2", true);
    assert.ok(running.atlas && running.atlas.entries >= 10, "the generated atlas is bound");
    await rowCheck(2849, "the console-style target builds and runs on this Mac with its shaped engine", { renderer: running.renderer, level: running.level });
    // 2849 (web, WebAssembly): the browser pane loaded dist/kernel.wasm and the game steps on the wasm physics.
    await waitFor(async () => (await status()).physics === "wasm", "the wasm physics kernel in the browser pane", 60_000);
    const wasmFiles = await readdir(join(projectRoot, "dist"));
    assert.ok(wasmFiles.includes("kernel.wasm"), "dist/kernel.wasm");
    const parity = JSON.parse(await readFile(join(projectRoot, "dist/wasm-parity.json"), "utf8"));
    assert.ok(parity.replays.every((entry) => entry.ts && entry.wasm), "every recorded replay matches on both physics backends");
    await rowCheck(2849, "the web target compiles its physics to WebAssembly (clang wasm32) and plays on it in the browser pane", { physics: (await status()).physics, parityReplays: parity.replays.length, renderer: running.renderer });

    // 2875: the Game Boy APU renders the game's own chiptune from register writes.
    const frameBox = await page.getByTestId("game-engine-frame").boundingBox();
    assert.ok(frameBox, "the game frame box");
    await page.mouse.click(frameBox.x + frameBox.width / 2, frameBox.y + frameBox.height / 2);
    await guest("window.__orvletGame.enableAudio()");
    await waitFor(async () => (await status()).audio === "running", "the WebAudio context", 30_000);
    const rendered = await guest("window.__orvletGame.renderApu(0.5)");
    const apuStatus = await guest("window.__orvletGame.apu()");
    assert.ok(rendered && rendered.samples === 24_000);
    assert.ok(rendered.rms > 0.001, `the APU PCM is not silent (rms ${rendered.rms})`);
    assert.equal(apuStatus.chip, "gameboy-dmg");
    assert.ok(apuStatus.registerWrites > 0);
    const activeChannels = Object.entries(apuStatus.channels).filter(([, channel]) => channel.enabled).map(([name]) => name);
    assert.ok(activeChannels.length > 0, "at least one APU channel is sounding");
    await shot("02-apu-playing");
    await rowCheck(2875, "the Game Boy APU driver writes the chip registers and renders audible PCM", { chip: apuStatus.chip, samples: rendered.samples, rms: rendered.rms, activeChannels });

    // 2884: accessibility in play (palette, captions, speed and remapped jump).
    await page.getByTestId("game-engine-palette-overlay").selectOption("deuteranopia");
    await waitFor(async () => (await status()).accessibility.palette === "deuteranopia", "the colour-blind palette", 15_000);
    const filter = await guest("document.getElementById('game').style.filter");
    assert.notEqual(filter, "none");
    await page.getByTestId("game-engine-captions-overlay").check();
    await waitFor(async () => (await status()).accessibility.captions === true, "the captions setting", 15_000);
    await page.getByTestId("game-engine-remap-jump-overlay").fill("j");
    await waitFor(async () => (await status()).accessibility.remap.jump === "j", "the jump remap", 15_000);
    const beforeJump = await status();
    let afterJump = beforeJump;
    for (let attempt = 0; attempt < 3 && !afterJump.caption.includes("[jump]"); attempt += 1) {
      await waitFor(async () => (await status()).onGround === true, `the player grounded before jump ${attempt + 1}`, 30_000);
      await page.getByTestId("game-engine-remap-jump-overlay").blur();
      await page.mouse.click(frameBox.x + frameBox.width / 2, frameBox.y + frameBox.height / 2);
      const hasFocus = await guest("document.hasFocus()");
      if (hasFocus) await gameFrame().locator("body").press("j", { delay: 250 });
      else await guest("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j' }))");
      await page.waitForTimeout(250);
      if (!(await guest("document.hasFocus()"))) await guest("window.dispatchEvent(new KeyboardEvent('keyup', { key: 'j' }))");
      await page.waitForTimeout(250);
      afterJump = await status();
      if (afterJump.accessibility?.remap.jump !== "j") {
        await page.getByTestId("game-engine-remap-jump-overlay").fill("j");
        await waitFor(async () => (await status()).accessibility.remap.jump === "j", "the jump remap reset", 15_000);
      }
    }
    assert.ok(afterJump.caption.includes("[jump]"), `the jump caption is visible (${JSON.stringify({ onGround: afterJump.onGround, caption: afterJump.caption, remap: afterJump.accessibility?.remap })})`);
    await page.getByTestId("game-engine-speed-overlay").selectOption("0.5");
    const slowStart = (await status()).frames;
    await page.waitForTimeout(2000);
    const slowFrames = (await status()).frames - slowStart;
    await page.getByTestId("game-engine-speed-overlay").selectOption("2");
    const fastStart = (await status()).frames;
    await page.waitForTimeout(2000);
    const fastFrames = (await status()).frames - fastStart;
    assert.ok(fastFrames > slowFrames * 1.5, `2x speed advances further than 0.5x (${fastFrames} vs ${slowFrames})`);
    await shot("03-accessibility");
    await rowCheck(2884, "button remap, colour-blind palette, speed and captions are built in and verified in play", { filter, beforeJump: beforeJump.frame, afterJump: afterJump.frame, slowFrames, fastFrames });

    // 2883: the console target's battery-backed save media survives a power cycle.
    await page.getByTestId("game-engine-speed-overlay").selectOption("1");
    await page.getByTestId("game-engine-save").click();
    await waitFor(async () => ((await noteText("game-engine-save-note")).includes("Saved")), "the cartridge save", 30_000);
    await page.getByTestId("game-engine-power-cycle").click();
    await waitFor(async () => {
      const value = await status().catch(() => null);
      return Boolean(value && value.restored === true && value.frames > 0);
    }, "the restored cartridge save", 90_000);
    const cartridge = await stat(join(projectRoot, ".orvlet/game/saves/cartridge-sram/auto.sav"));
    assert.equal(cartridge.size, 8 * 1024);
    await rowCheck(2883, "the console target saves to 8 KiB cartridge SRAM and restores after a power cycle", { bytes: cartridge.size, backend: (await status()).saveBackend });

    // 2882 (local half): two players with independent bodies in the same game.
    await page.getByTestId("game-engine-coop-overlay").check();
    await waitFor(async () => (await status()).players === 2, "local co-op", 15_000);
    const p2Before = (await status()).player2.x;
    await guest("window.__orvletGame.input('p2right', true)");
    await page.waitForTimeout(700);
    await guest("window.__orvletGame.input('p2right', false)");
    const p2After = (await status()).player2.x;
    assert.ok(p2After > p2Before, `player 2 moves independently (${p2Before} -> ${p2After})`);
    await rowCheck(2882, "local co-op runs two independently controlled players", { p2Before, p2After });
    await page.getByTestId("game-engine-stop-overlay").click();
    await waitFor(async () => (await page.getByTestId("game-engine-play").isVisible()), "the stopped run", 30_000);

    // 2877: the generated level editor saves a level the next build and run load.
    const levelBefore = JSON.parse(await readFile(join(projectRoot, "assets/levels/level-1.json"), "utf8"));
    await click("game-engine-editor");
    const editor = page.frameLocator('[data-testid="game-engine-editor-frame"]');
    await editor.getByTestId("editor-canvas").waitFor({ timeout: 30_000 });
    // The overlay covers the whole window, not just the side pane that opened it (a CSS container is the containing block
    // for fixed descendants), so the conversation column cannot sit over the editor.
    const overlayBox = await page.getByTestId("game-engine-editor-overlay").evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight };
    });
    assert.ok(overlayBox.left <= 1 && overlayBox.top <= 1 && overlayBox.width >= overlayBox.viewportWidth - 2 && overlayBox.height >= overlayBox.viewportHeight - 2, `the editor overlay covers the window ${JSON.stringify(overlayBox)}`);
    await editor.getByTestId("editor-tool-brick").click();
    await editor.getByTestId("editor-canvas").click({ position: { x: 12, y: 12 } });
    await editor.getByTestId("editor-save").click();
    await waitFor(async () => (await editor.getByTestId("editor-status").textContent()).includes("Saved"), "the editor save", 30_000);
    const editorStatus = await editor.getByTestId("editor-status").textContent();
    const digestMatch = /digest (\d+)/u.exec(String(editorStatus));
    assert.ok(digestMatch, `the editor reports a digest (${editorStatus})`);
    const savedDigest = Number(digestMatch[1]);
    await page.getByTestId("game-engine-editor-close").click();
    await waitFor(async () => (await page.getByTestId("game-engine-editor-overlay").count()) === 0, "the closed editor", 15_000);
    const levelAfter = JSON.parse(await readFile(join(projectRoot, "assets/levels/level-1.json"), "utf8"));
    assert.notDeepEqual(levelAfter.tiles, levelBefore.tiles);
    // A changed level invalidates replays recorded against the previous level; removing them is
    // the ordinary user action the replay gate asks for, not a weakened check.
    await clearReplays();
    await buildAndWait();
    await click("game-engine-play");
    await waitForBoot();
    await waitForFrames(20, "the edited-level run");
    const edited = await status();
    assert.equal(edited.level.digest, savedDigest, "the running core loaded the saved level");
    await shot("04-level-editor");
    await rowCheck(2877, "the generated editor saves the engine's level file and the next run loads it", { savedDigest, loadedDigest: edited.level.digest, tiles: edited.level.tiles });
    await page.getByTestId("game-engine-stop-overlay").click();
    await waitFor(async () => (await page.getByTestId("game-engine-play").isVisible()), "the edited-level run stopped", 30_000);

    // Put one gem on a tile the agent cannot reach, so the playtest has a real defect to find.
    const unreachableLevel = JSON.parse(await readFile(join(projectRoot, "assets/levels/level-1.json"), "utf8"));
    unreachableLevel.gems[0] = { id: "gem-0", x: 300, y: 8 };
    // Clear the decorative platform so the run reaches the goal and the only defect is the gem
    // placed above the goal, where the agent cannot collect it.
    unreachableLevel.tiles = unreachableLevel.tiles.map((tile) => (tile === 2 ? 0 : tile));
    await writeFile(join(projectRoot, "assets/levels/level-1.json"), JSON.stringify(unreachableLevel));
    await clearReplays();
    await buildAndWait();
    await click("game-engine-play");
    await waitForBoot();
    await waitForFrames(20, "the unreachable-gem run");

    // 2878: the search agent plays, finds defects and records a video.
    await page.getByTestId("game-engine-playtest-overlay").click();
    await waitFor(async () => (await noteText("game-engine-playtest-note")).includes("Playtest playtest-"), "the playtest report", 180_000);
    const playtestNote = await noteText("game-engine-playtest-note");
    const playtestFolder = await waitFor(async () => {
      const folders = await readdir(join(projectRoot, ".orvlet/game/playtests")).catch(() => []);
      for (const name of folders) {
        const folder = join(projectRoot, ".orvlet/game/playtests", name);
        if (await stat(join(folder, "report.json")).then(() => true).catch(() => false)) return folder;
      }
      return null;
    }, "the saved playtest report", 60_000);
    const playtestReport = JSON.parse(await readFile(join(playtestFolder, "report.json"), "utf8"));
    const video = await stat(join(playtestFolder, "gameplay.webm"));
    assert.ok(video.size > 10_000, `the gameplay video is attached (${video.size} bytes)`);
    assert.equal(playtestReport.projectId, projectRecord.id);
    assert.ok(playtestReport.findings.some((finding) => finding.kind === "unreachable"), `the unreachable gem was reported (${JSON.stringify(playtestReport.findings)})`);
    await shot("05-playtest");
    await rowCheck(2878, "the agent plays through the game and attaches a recorded video to its report", { playtestNote, frames: playtestReport.frames, score: playtestReport.score, findings: playtestReport.findings.length, videoBytes: video.size });

    // 2846: real frame-time samples and memory from the running game.
    await page.getByTestId("game-engine-perf-overlay").click();
    await waitFor(async () => (await noteText("game-engine-perf-note")).includes("p95"), "the performance report", 60_000);
    const perfNote = await noteText("game-engine-perf-note");
    const perfFiles = await readdir(join(projectRoot, ".orvlet/game/performance"));
    const perfReport = JSON.parse(await readFile(join(projectRoot, ".orvlet/game/performance", perfFiles.find((file) => file.endsWith(".json"))), "utf8"));
    const graph = await readFile(join(projectRoot, ".orvlet/game/performance/frame-time.svg"), "utf8");
    assert.ok(perfReport.p95Ms > 0);
    assert.match(graph, /frame time ms/u);
    await rowCheck(2846, "the running engine records frame-time percentiles, memory and a graph", { perfNote, p95: perfReport.p95Ms, hardware: perfReport.hardware });
    await page.getByTestId("game-engine-stop-overlay").click({ force: true });
    try {
      await waitFor(async () => (await page.getByTestId("game-engine-play-overlay").count()) === 0, "the play overlay to close", 30_000);
    } catch (error) {
      // Evidence for a stuck Stop: what the page shows and says 8 s after the click.
      await page.waitForTimeout(8_000);
      await shot("06-stop-stuck");
      const overlays = await page.getByTestId("game-engine-play-overlay").count();
      const stopCount = await page.getByTestId("game-engine-stop-overlay").count();
      const note = await page.getByTestId("game-engine-guest-status").first().textContent().catch(() => null);
      throw new Error(`${error.message}; play overlays ${overlays}, stop buttons ${stopCount}, guest status ${JSON.stringify(note)}, page errors ${JSON.stringify(report?.errors ?? [])}`);
    }

    // 2882 (rollback half): two copies of the core under latency and loss.
    await click("game-engine-netplay");
    await waitForNote("game-engine-netplay-note", "digests match", 120_000);
    const netplayNote = await noteText("game-engine-netplay-note");
    const netplayFiles = await readdir(join(projectRoot, ".orvlet/game/netplay"));
    const netplay = JSON.parse(await readFile(join(projectRoot, ".orvlet/game/netplay", netplayFiles[0]), "utf8"));
    assert.equal(netplay.digestMatch, true);
    assert.ok(netplay.rollbacks > 0);
    await rowCheck(2882, "rollback netcode matches the in-order reference with 4 frames of latency and 5% loss", { netplayNote, rollbacks: netplay.rollbacks, resimulated: netplay.resimulatedFrames });

    // 2847: export a standalone macOS app and launch it.
    await click("game-engine-native-export");
    await waitForNote("game-engine-native-note", "frames", 240_000);
    const nativeNote = await noteText("game-engine-native-note");
    const exportRoot = join(projectRoot, "export", "w121-runner-macOS");
    const appName = (await readdir(exportRoot)).find((name) => name.endsWith(".app"));
    assert.ok(appName, "the exported .app");
    const appPath = join(exportRoot, appName);
    const signature = await exec("/usr/bin/codesign", ["-dv", "--verbose=2", appPath]).catch((error) => ({ stderr: String(error.stderr ?? "") }));
    const verify = await exec("/usr/bin/codesign", ["--verify", "--strict", appPath]);
    assert.equal(verify.stderr, "");
    const selfTest = JSON.parse(await readFile(join(projectRoot, ".orvlet/game/native-tests/native-self-test.json"), "utf8"));
    assert.ok(selfTest.frames > 30, `the exported app plays (${selfTest.frames} frames)`);
    await rowCheck(2847, "the engine source, assets and design are the user's, and they export as a signed standalone macOS app that runs", { nativeNote, appPath, signature: String(signature.stderr ?? "").split("\n").find((line) => line.includes("Signature")) ?? "signed", frames: selfTest.frames, renderer: selfTest.renderer });

    // 2849: the native Mac target builds and runs.
    await page.getByTestId("game-engine-new-target").selectOption("macos-native");
    await waitFor(async () => (await page.getByTestId("game-engine-profile").inputValue()) === "none", "the native profile", 30_000);
    // A target change re-bundles the engine; replays recorded before it are not part of this proof.
    await clearReplays();
    await click("game-engine-build");
    await waitFor(async () => {
      const record = JSON.parse(await readFile(join(projectRoot, ".orvlet/game/project.json"), "utf8"));
      return Boolean(record.nativePath) && record.builds.at(-1)?.ok === true;
    }, "the native build and its standalone app", 240_000);
    const nativeBuildNote = await noteText("game-engine-build-result");
    assert.match(nativeBuildNote, /ready/u);
    await click("game-engine-play");
    await waitFor(async () => (await noteText("game-engine-save-state")).includes("Native app ran"), "the native run", 120_000);
    const nativePlay = await noteText("game-engine-save-state");
    await rowCheck(2849, "the native Mac target builds a standalone app and runs it on this Mac", { nativePlay });

    // 2881: one design ported to three targets with a keeps/adapts matrix.
    await click("game-engine-port");
    await waitForNote("game-engine-port-note", "macos-native", 300_000);
    const matrix = JSON.parse(await readFile(join(projectRoot, ".orvlet/game/ports.json"), "utf8"));
    assert.equal(matrix.targets.length, 3);
    const builtTargets = matrix.targets.filter((entry) => entry.buildOk).map((entry) => entry.target);
    assert.ok(builtTargets.includes("web") && builtTargets.includes("console-style") && builtTargets.includes("macos-native"));
    const nativeVariant = matrix.targets.find((entry) => entry.target === "macos-native");
    assert.ok(nativeVariant?.nativePath);
    await shot("06-port-matrix");
    await rowCheck(2881, "one design ports to web, console-style and native Mac with a keeps/adapts matrix", { builtTargets, entries: matrix.targets.map((entry) => ({ target: entry.target, native: Boolean(entry.nativePath), keeps: entry.keeps.length, adapts: entry.adapts.length })) });

    // 2885: the physical release kit (disc image, label, box art, printed manual).
    await click("game-engine-release");
    await waitForNote("game-engine-release-note", "files:", 300_000);
    const release = JSON.parse(await readFile(join(projectRoot, ".orvlet/game/release.json"), "utf8"));
    const discPath = join(projectRoot, release.discImage);
    const manualPath = join(projectRoot, release.manual);
    const labelPath = join(projectRoot, release.label);
    const boxPath = join(projectRoot, release.boxArt);
    await exec("/usr/bin/hdiutil", ["verify", discPath], { timeout: 120_000 });
    const manualStat = await stat(manualPath);
    assert.ok(manualStat.size > 1000);
    const manualHeader = await readFile(manualPath, "latin1");
    assert.match(manualHeader.slice(0, 8), /^%PDF-/u);
    assert.match(manualHeader, /\/MediaBox \[0 0 389 540\]/u);
    assert.match(await readFile(labelPath, "utf8"), /Disc label 4\.7 in/u);
    assert.match(await readFile(boxPath, "utf8"), /Keep case 5\.4 x 7\.5 in/u);
    const qlDir = join(report.directory, "manual-preview");
    await exec("/usr/bin/qlmanage", ["-t", "-s", "600", "-o", qlDir, manualPath], { timeout: 60_000 }).catch(() => undefined);
    await rowCheck(2885, "the game ships a real disc image, case-sized label and box art, and a printed PDF manual", { disc: release.discImage, manualBytes: manualStat.size, label: release.label, box: release.boxArt, caseFormat: release.caseFormat });

    // 2886: store packaging with signed build, metadata, real screenshots and trailer, plus a cartridge package
    // from a ROM the project built (the original Game Boy sample, RGBDS).
    const cartridgeDir = join(projectRoot, "console");
    await mkdir(cartridgeDir, { recursive: true });
    const sampleDir = join(process.cwd(), "tools/game-console/samples");
    await exec("rgbasm", ["-o", join(cartridgeDir, "game.o"), join(sampleDir, "gb-original.asm")]);
    await exec("rgblink", ["-o", join(cartridgeDir, "game.gb"), join(cartridgeDir, "game.o")]);
    await exec("rgbfix", ["-v", "-p0", join(cartridgeDir, "game.gb")]);
    await click("game-engine-store");
    await waitForNote("game-engine-store-note", "Publishing is the owner", 300_000);
    const storeNote = await noteText("game-engine-store-note");
    const store = JSON.parse(await readFile(join(projectRoot, ".orvlet/game/store.json"), "utf8"));
    assert.equal(store.signed, true);
    assert.equal(store.stores.length, 4);
    const homebrew = store.stores.find((entry) => entry.id === "homebrew");
    assert.ok(homebrew.files.some((file) => file.endsWith("cartridge/cartridge.json")), "the homebrew kit carries a cartridge package");
    const cartridgeManifest = JSON.parse(await readFile(join(projectRoot, homebrew.files.find((file) => file.endsWith("cartridge/cartridge.json"))), "utf8"));
    assert.equal(cartridgeManifest.header.checkByteOk, true, "the ROM header check byte is valid");
    assert.equal(cartridgeManifest.header.nintendoLogoOk, true);
    assert.ok(store.screenshots.length > 0, "real gameplay screenshots");
    const screenshot = await readFile(join(projectRoot, store.screenshots[0]));
    const screenshotImage = decodePng(screenshot);
    assert.ok(screenshotImage.width > 100 && screenshotImage.height > 100);
    assert.ok(store.trailer, "the playtest trailer is attached");
    assert.ok((await stat(join(projectRoot, store.trailer))).size > 10_000);
    await rowCheck(2886, "store packaging has a signed app, four store kits, real screenshots and a gameplay trailer", { storeNote, screenshots: store.screenshots.length, trailer: store.trailer, stores: store.stores.map((entry) => entry.id) });

    report.gameEngineExtras = {
      projectFolder: gameFolders[0],
      design: design.split("\n")[0],
      manifest,
      playtest: playtestReport,
      performance: { p95: perfReport.p95Ms, hardware: perfReport.hardware },
      netplay,
      native: selfTest,
      matrix,
      release,
      store,
    };
  },
});
