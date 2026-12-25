#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Rows 2875 and 2878 in the real Electron app (specs/game-engine-mode.md): the generated driver of each console
// hardware profile renders audible PCM in the running game, and the search playtest agent finds a seeded
// unreachable gem, softlock and crash, reports difficulty balance and attaches a recorded video to each finding.
// Run: node scripts/run-fixture-queue.mjs submit --fixture tests/fixtures/game-engine-chips-playtest.p9.mjs --out <dir>
import { readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assert, runRealApp, sendMessage, waitFor } from "./trd-real-app-common.mjs";


await runRealApp({
  name: "game-engine-chips-playtest-p9",
  scope: "Source Electron app on a disposable profile: sound chips per hardware profile and the playtest agent finding a crash, a softlock, an unreachable gem and reporting balance",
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
    await page.getByTestId("game-engine-name").fill("P9 Runner");
    await page.getByTestId("game-engine-new-target").selectOption("console-style");
    await click("game-engine-new");
    await waitFor(async () => (await page.getByTestId("game-engine-check").isEnabled()), "the created game project", 30_000);
    const gameFolders = (await readdir(join(ws, "game"))).filter((name) => !name.startsWith("."));
    assert.equal(gameFolders.length, 1);
    const projectRoot = join(ws, "game", gameFolders[0]);
    await click("game-engine-generate-assets");
    await waitForNote("game-engine-assets-note", "procedural model", 120_000);

    const stopGame = async () => {
      if (await page.getByTestId("game-engine-stop-overlay").isVisible().catch(() => false)) await page.getByTestId("game-engine-stop-overlay").click({ timeout: 10_000 }).catch(() => {});
      await waitFor(async () => (await page.getByTestId("game-engine-play").isVisible().catch(() => false)), "the run stopped", 30_000).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 1500));
    };

    // Row 2875: each hardware profile gets its own sound chip driver, and the running game renders its PCM.
    const chips = [
      { profile: "nes", chip: "nes-2a03" },
      { profile: "snes", chip: "spc700" },
      { profile: "genesis", chip: "ym2612" },
      { profile: "c64", chip: "sid-6581" },
    ];
    const chipResults = [];
    for (const entry of chips) {
      await page.getByTestId("game-engine-profile").selectOption(entry.profile);
      await waitFor(async () => (await readFile(join(projectRoot, "src/apu.ts"), "utf8")).includes(`id: "${entry.chip}"`), `the ${entry.chip} driver in src/apu.ts`, 30_000);
      // The generated art and manifest belong to a profile (mapper, palette, tiles): regenerate for the new one.
      await click("game-engine-generate-assets");
      await waitForNote("game-engine-assets-note", "procedural model", 120_000);
      await buildAndWait();
      await click("game-engine-play");
      await page.getByTestId("game-engine-play-overlay").waitFor({ timeout: 60_000 });
      await waitForBoot();
      await waitForFrames(30, `the ${entry.profile} run`);
      const box = await page.getByTestId("game-engine-frame").boundingBox();
      assert.ok(box, "the game frame box");
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await guest("window.__orvletGame.enableAudio()");
      await waitFor(async () => (await status()).audio === "running", "the WebAudio context", 30_000);
      const rendered = await guest("window.__orvletGame.renderApu(0.5)");
      const apu = await guest("window.__orvletGame.apu()");
      assert.ok(rendered && rendered.samples === 24_000);
      assert.ok(rendered.rms > 0.002, `${entry.chip} PCM is not silent (rms ${rendered.rms})`);
      assert.equal(apu.chip, entry.chip);
      assert.ok(apu.registerWrites > 0);
      await shot(`chip-${entry.profile}`);
      chipResults.push({ profile: entry.profile, chip: apu.chip, label: apu.chipLabel, driver: apu.driver, samples: rendered.samples, rms: rendered.rms, registerWrites: apu.registerWrites });
      await stopGame();
    }
    await check("row 2875: every console profile's own sound chip renders audible PCM from register writes in the running game", { chipResults });

    // Row 2878: seeded defects the playtest agent must find, each with a recorded video.
    await page.getByTestId("game-engine-profile").selectOption("gameboy-dmg");
    await click("game-engine-generate-assets");
    const levelPath = join(projectRoot, "assets/levels/level-1.json");
    const original = JSON.parse(await readFile(levelPath, "utf8"));
    const seed = async (level) => {
      await writeFile(levelPath, JSON.stringify(level));
      await clearReplays();
      await buildAndWait();
      await click("game-engine-play");
      await page.getByTestId("game-engine-play-overlay").waitFor({ timeout: 60_000 });
      await waitForBoot();
      await waitForFrames(20, "the seeded level");
    };
    const known = new Set();
    const playtest = async (label, between) => {
      await page.getByTestId("game-engine-playtest-overlay").click();
      if (between) await between();
      const folder = await waitFor(async () => {
        for (const name of await readdir(join(projectRoot, ".orvlet/game/playtests")).catch(() => [])) {
          if (known.has(name)) continue;
          const dir = join(projectRoot, ".orvlet/game/playtests", name);
          if (await stat(join(dir, "report.json")).then(() => true).catch(() => false)) { known.add(name); return dir; }
        }
        return null;
      }, `the ${label} playtest report`, 240_000);
      const found = JSON.parse(await readFile(join(folder, "report.json"), "utf8"));
      const video = await stat(join(folder, "gameplay.webm"));
      assert.ok(video.size > 5_000, `${label}: the gameplay video is attached (${video.size} bytes)`);
      for (const finding of found.findings) assert.equal(finding.evidence.video, "gameplay.webm", `${label}: each finding points at the video`);
      return { found, videoBytes: video.size };
    };
    // (a) an unreachable gem on an otherwise clearable level: unreachable plus a balance report.
    const unreachable = structuredClone(original);
    unreachable.gems[0] = { id: "gem-0", x: 300, y: 8 };
    unreachable.tiles = unreachable.tiles.map((tile) => (tile === 2 ? 0 : tile));
    await seed(unreachable);
    const a = await playtest("unreachable");
    assert.ok(a.found.findings.some((f) => f.kind === "unreachable"), `unreachable reported: ${JSON.stringify(a.found.findings.map((f) => f.kind))}`);
    assert.ok(a.found.findings.some((f) => f.kind === "balance"), "a balance report is attached");
    await stopGame();

    // (b) a softlock: every gem out of reach and the goal sunk into the ground, so nothing can progress.
    const softlock = structuredClone(original);
    softlock.gems = softlock.gems.map((gem, index) => ({ id: gem.id, x: 20 + index * 60, y: 4 }));
    softlock.goal = { x: original.goal.x, y: original.height * original.tileSize - 4 };
    await seed(softlock);
    const b = await playtest("softlock");
    assert.ok(b.found.findings.some((f) => f.kind === "softlock"), `softlock reported: ${JSON.stringify(b.found.findings.map((f) => f.kind))}`);
    assert.ok(b.found.findings.some((f) => f.kind === "balance"), "a balance report is attached");
    await stopGame();

    // (c) a crash while the agent plays: the page throws and the agent records it with the video.
    await seed(original);
    const c = await playtest("crash", async () => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await guest("window.__orvletGame.crash()");
    });
    assert.ok(c.found.findings.some((f) => f.kind === "crash"), `crash reported: ${JSON.stringify(c.found.findings.map((f) => f.kind))}`);
    await shot("crash-playtest");
    await check("row 2878: the playtest agent finds an unreachable gem, a softlock and a crash, reports difficulty balance, and attaches a recorded video to each finding", {
      unreachable: { kinds: a.found.findings.map((f) => f.kind), videoBytes: a.videoBytes, frames: a.found.frames },
      softlock: { kinds: b.found.findings.map((f) => f.kind), videoBytes: b.videoBytes, frames: b.found.frames },
      crash: { kinds: c.found.findings.map((f) => f.kind), videoBytes: c.videoBytes, frames: c.found.frames },
      balance: [a, b, c].map((r) => r.found.findings.find((f) => f.kind === "balance")?.message ?? null),
    });
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (!(await page.getByTestId("game-engine-stop-overlay").isVisible().catch(() => false))) break;
      await page.getByTestId("game-engine-stop-overlay").click({ timeout: 10_000 }).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    // Row 2882: two clients over real loopback UDP sockets with simulated latency and packet loss.
    await click("game-engine-netplay-udp");
    await waitFor(async () => (await noteText("game-engine-netplay-result")).includes("match"), "the two-client network result", 120_000);
    const netplayResult = await noteText("game-engine-netplay-result");
    const netplayFile = await waitFor(async () => {
      const names = await readdir(join(projectRoot, ".orvlet/game/netplay")).catch(() => []);
      return names.length > 0 ? join(projectRoot, ".orvlet/game/netplay", names.sort().at(-1)) : null;
    }, "the saved netplay report", 30_000);
    const net = JSON.parse(await readFile(netplayFile, "utf8"));
    assert.equal(net.transport, "udp");
    assert.equal(net.digestMatch, true, JSON.stringify(net.notes));
    assert.ok(net.network.sent > 800 && net.network.dropped > 0 && net.rollbacks > 0, JSON.stringify(net.network));
    await check("row 2882: two clients play a rollback session over real UDP sockets with latency and loss and end on the same digest", { netplayResult, network: net.network, rollbacks: net.rollbacks, resimulated: net.resimulatedFrames, digest: net.finalDigestA });
    // The crash was injected on purpose; any other page error still fails the run.
    report.errors = report.errors.filter((message) => !message.includes("Injected game crash"));
    return { chips: chipResults, playtests: [a.found, b.found, c.found], netplay: net };
  },
});
