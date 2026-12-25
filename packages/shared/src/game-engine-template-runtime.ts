import { GAME_RUNTIME_BOOT_TEMPLATE } from "./game-engine-template-runtime-boot.js";
// SPDX-License-Identifier: Apache-2.0
/* eslint-disable max-lines -- the generated runtime is one string the project receives as src/main.ts, so the loop, saves, APU hooks, accessibility and agent stay in one readable unit. */
// Copyright 2026 Orvlet contributors.
/**
 * The generated game's browser runtime (specs/game-engine-mode.md, rows 2845, 2848, 2874, 2875,
 * 2877, 2878, 2879, 2883, 2884, 2887). It is written into the project as `src/main.ts`: fixed
 * 60 Hz simulation with an animation frame accumulator, the generated texture atlas on WebGPU with a
 * WebGL2 fallback, the Game Boy APU driver, input recording for replay regression, per-target save
 * media, accessibility settings, the CRT filter, mods and the search playtest agent.
 */
export const GAME_RUNTIME_TEMPLATE = String.raw`// Orvlet game runtime (generated for this game).
import { ASSETS, LEVEL, LEVEL_DIGEST, WORLD, cloneState, createState, decodeSave, digest, encodeSave, frameSprites, physicsBackend, step, useKernel, type InputState, type PhysicsKernel, type State } from "./core";
import { createMusicBox, CHIP } from "./apu";
import type { AtlasImage, Renderer } from "./renderer-types";
import { createWebGL2Renderer } from "./renderer-webgl2";
import { createWebGPURenderer } from "./renderer-webgpu";

const config = new URLSearchParams(location.search);
const parts = location.pathname.split("/");
const TOKEN = parts.length > 2 && parts[1] === "r" ? parts[2] : "";
const API = TOKEN ? "/r/" + TOKEN + "/api" : "";
const CANVAS_WIDTH = 320;
const CANVAS_HEIGHT = 180;
const STEP_SECONDS = 1 / 60;
const seed = Number(config.get("seed") || "7") >>> 0;
const backend = config.get("backend") || "file";
const capacity = Number(config.get("capacity") || "65536") >>> 0;

const canvas = document.getElementById("game") as HTMLCanvasElement;
const titleNode = document.getElementById("title") as HTMLDivElement;
const scoreNode = document.getElementById("score") as HTMLDivElement;
const frameNode = document.getElementById("frame") as HTMLDivElement;
const noteNode = document.getElementById("note") as HTMLDivElement;
const captionNode = document.getElementById("captions") as HTMLDivElement | null;

const input: InputState = { left: false, right: false, jump: false, start: false };
const input2: InputState = { left: false, right: false, jump: false, start: false };
let previousInput: InputState = { left: false, right: false, jump: false, start: false };
let state: State = createState(seed);
let renderer: Renderer | null = null;
let atlas: AtlasImage | null = null;
let frames = 0;
let accumulator = 0;
let lastTime = 0;
let fps = 0;
let fpsFrames = 0;
let fpsSince = 0;
let restored = false;
let crt = config.get("crt") === "1";
let crashed = false;
let lastScore = 0;
let savedReplayId = "";
let startSnapshot = "";
let lastDigest = 0;
let coop = config.get("coop") === "1";
let captionUntil = 0;
let captionText = "";
const music = createMusicBox();
const inputs: { frame: number; action: string; pressed: boolean }[] = [];
const digests: number[] = [];
const mods: string[] = [];
const modHandlers: Record<string, ((payload: unknown) => void)[]> = { start: [], frame: [], collect: [], clear: [] };
const presentation = { title: "STAR RUNNER", hudColor: "#f4d35e", note: "" };
const accessibility = {
  version: 1,
  remap: { left: config.get("leftKey") || "ArrowLeft", right: config.get("rightKey") || "ArrowRight", jump: config.get("jumpKey") || " ", start: config.get("startKey") || "Enter" },
  pad: { left: 14, right: 15, jump: 0, start: 9 },
  palette: config.get("palette") || "default",
  speed: Math.max(0.25, Math.min(4, Number(config.get("speed") || "1"))),
  captions: config.get("captions") === "1",
};

function log(level: string, message: string, extra?: Record<string, unknown>): void {
  if (!API) return;
  void fetch(API + "/log", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ level, message: String(message).slice(0, 8000), frame: state.frame, at: new Date().toISOString(), ...(extra || {}) }),
  }).catch(() => undefined);
}

async function post(path: string, body: unknown): Promise<unknown> {
  if (!API) return null;
  try {
    const response = await fetch(API + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

function applyPresentation(): void {
  titleNode.textContent = presentation.title;
  document.body.style.setProperty("--hud-color", presentation.hudColor);
  noteNode.textContent = presentation.note;
}

function caption(text: string): void {
  captionText = text;
  captionUntil = frames + 120;
  if (captionNode && accessibility.captions) captionNode.textContent = text;
}

function applyAccessibility(): void {
  const filter = accessibility.palette === "default" ? "none"
    : accessibility.palette === "deuteranopia" ? "saturate(1.45) hue-rotate(8deg) contrast(1.15)"
    : accessibility.palette === "protanopia" ? "saturate(1.35) hue-rotate(-8deg) contrast(1.15)"
    : accessibility.palette === "tritanopia" ? "saturate(1.5) hue-rotate(22deg) contrast(1.1)"
    : "contrast(1.65) saturate(0.55)";
  canvas.style.filter = filter;
  document.body.dataset.palette = accessibility.palette;
  if (captionNode) {
    captionNode.style.display = accessibility.captions ? "block" : "none";
    if (!accessibility.captions) captionNode.textContent = "";
  }
}

async function loadMods(): Promise<void> {
  if (config.get("mods") !== "1") return;
  const files = (config.get("modFiles") || "example-boost.mod.js").split(",").map((value) => value.trim()).filter(Boolean);
  for (const file of files) {
    try {
      const url = new URL("./mods/" + file, location.href).href;
      const imported = (await import(url)) as { id?: string; default?: (api: unknown) => void };
      const api = {
        setPresentation(next: Partial<typeof presentation>) { Object.assign(presentation, next); applyPresentation(); },
        on(event: string, handler: (payload: unknown) => void) { (modHandlers[event] || (modHandlers[event] = [])).push(handler); },
        getState() { return { frame: state.frame, score: state.score, over: state.over, title: presentation.title }; },
        toast(text: string) { noteNode.textContent = String(text).slice(0, 200); },
        emit(event: string, payload: unknown) { for (const handler of modHandlers[event] || []) handler(payload); },
      };
      if (typeof imported.default === "function") imported.default(api);
      mods.push(imported.id || file.replace(/\.mod\.js$/u, ""));
      log("info", "mod loaded: " + (imported.id || file));
    } catch (error) {
      log("warn", "mod " + file + " did not load: " + (error instanceof Error ? error.message : String(error)));
    }
  }
}

function emit(event: string, payload: unknown): void {
  for (const handler of modHandlers[event] || []) {
    try { handler(payload); } catch (error) { log("warn", "mod handler failed: " + (error instanceof Error ? error.message : String(error))); }
  }
}

function setAction(action: string, pressed: boolean): void {
  if (action === "left" || action === "right" || action === "jump" || action === "start") input[action] = pressed;
  if (action === "p2left" || action === "p2right" || action === "p2jump" || action === "p2start") input2[action.slice(2) as "left" | "right" | "jump" | "start"] = pressed;
}

function recordInputs(atFrame: number): void {
  const actions = ["left", "right", "jump", "start"] as const;
  for (const action of actions) {
    if (input[action] !== previousInput[action]) {
      inputs.push({ frame: atFrame, action, pressed: input[action] });
      previousInput = { ...previousInput, [action]: input[action] };
    }
  }
}

function noteFor(action: "jump" | "collect" | "clear" | "hurt"): void {
  music.sfx(action);
  if (accessibility.captions) caption(action === "jump" ? "[jump]" : action === "collect" ? "[gem collected]" : action === "clear" ? "[level clear]" : "[hit]");
}

function tick(): void {
  if (crashed) return;
  const atFrame = frames + 1;
  recordInputs(atFrame);
  const beforeScore = state.score;
  const wasGround = state.onGround;
  if (input.jump && wasGround) noteFor("jump");
  step(state, input, coop ? input2 : undefined);
  music.tick(frames);
  digests.push(digest(state));
  frames = digests.length;
  if (state.score !== beforeScore) {
    noteFor("collect");
    emit("collect", { score: state.score });
  }
  if (state.over && presentation.note === "") {
    emit("clear", { score: state.score });
    noteFor("clear");
  }
  if (accessibility.captions && captionUntil > frames) {
    if (captionNode) captionNode.textContent = captionText;
  } else if (captionNode && accessibility.captions) {
    captionNode.textContent = "";
  }
  emit("frame", { frame: state.frame, score: state.score });
  lastDigest = digests[digests.length - 1] || 0;
  if (frames % 10 === 0) postState();
  if (agent.active) agentStep();
}

function postState(): void {
  void post("/state", {
    frames,
    fps,
    score: state.score,
    digest: lastDigest,
    renderer: renderer ? renderer.name : null,
    mods,
    over: state.over,
    message: state.message,
  });
}

function updateHud(): void {
  scoreNode.textContent = "SCORE " + state.score + " / " + state.gems.length + (coop ? "  P2 " + state.p2Score : "");
  frameNode.textContent = "FRAME " + state.frame;
  if (noteNode.textContent === "" && state.message) noteNode.textContent = state.message;
}

function animate(now: number): void {
  if (lastTime === 0) {
    lastTime = now;
    fpsSince = now;
  }
  const delta = Math.min(0.25, (now - lastTime) / 1000);
  lastTime = now;
  accumulator += delta * accessibility.speed;
  let steps = 0;
  while (accumulator >= STEP_SECONDS && steps < 8) {
    tick();
    accumulator -= STEP_SECONDS;
    steps += 1;
  }
  fpsFrames += 1;
  const elapsed = now - fpsSince;
  if (elapsed >= 500) {
    fps = Math.round((fpsFrames * 1000) / elapsed);
    fpsFrames = 0;
    fpsSince = now;
  }
  if (renderer && !crashed) renderer.draw(frameSprites(state), CANVAS_WIDTH, CANVAS_HEIGHT);
  updateHud();
  requestAnimationFrame(animate);
}

function bytesToBase64(bytes: Uint8Array): string {
  let text = "";
  for (let index = 0; index < bytes.length; index += 1) text += String.fromCharCode(bytes[index]);
  return btoa(text);
}

function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function loadAtlas(next: Renderer): Promise<void> {
  try {
    const injected = (window as unknown as { __ORVLET_ATLAS?: { manifest: unknown; pngBase64: string } }).__ORVLET_ATLAS;
    let manifest: { atlas: { width: number; height: number; entries: { id: string; x: number; y: number; w: number; h: number }[] } };
    let bytes: Uint8Array;
    if (injected) {
      manifest = injected.manifest as typeof manifest;
      bytes = base64ToBytes(injected.pngBase64);
    } else {
      const manifestResponse = await fetch(new URL("./assets/assets.json", location.href));
      manifest = (await manifestResponse.json()) as typeof manifest;
      const atlasResponse = await fetch(new URL("./assets/atlas.png", location.href));
      bytes = new Uint8Array(await atlasResponse.arrayBuffer());
    }
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const entries: Record<string, { x: number; y: number; w: number; h: number }> = {};
    for (const item of manifest.atlas.entries) entries[item.id] = { x: item.x, y: item.y, w: item.w, h: item.h };
    atlas = { image: bitmap, width: manifest.atlas.width, height: manifest.atlas.height, entries };
    next.setAtlas(atlas);
    log("info", "generated atlas loaded: " + manifest.atlas.entries.length + " sprites and tiles");
  } catch (error) {
    log("warn", "generated atlas did not load; solid-colour fallback: " + (error instanceof Error ? error.message : String(error)));
  }
}

async function chooseRenderer(): Promise<Renderer> {
  const requested = config.get("renderer") || "auto";
  if (requested !== "webgl2") {
    try {
      const gpuRenderer = await createWebGPURenderer(canvas);
      log("info", "renderer webgpu");
      return gpuRenderer;
    } catch (error) {
      if (requested === "webgpu") throw error;
      log("warn", "WebGPU unavailable, using WebGL2: " + (error instanceof Error ? error.message : String(error)));
    }
  }
  const fallback = createWebGL2Renderer(canvas);
  log("info", "renderer webgl2");
  return fallback;
}

async function saveGame(slot: string): Promise<{ ok: boolean; digest: number; bytes: number }> {
  const bytes = encodeSave(state);
  const stateDigest = digest(state);
  const result = await post("/save", { slot, backend, bytesBase64: bytesToBase64(bytes), stateDigest });
  log("info", "save written: slot=" + slot + " backend=" + backend + " bytes=" + bytes.length);
  return { ok: result !== null, digest: stateDigest, bytes: bytes.length };
}

async function loadGame(slot: string): Promise<{ ok: boolean; frame: number; score: number }> {
  if (!API) return { ok: false, frame: state.frame, score: state.score };
  try {
    const response = await fetch(API + "/save?slot=" + encodeURIComponent(slot));
    if (!response.ok) return { ok: false, frame: state.frame, score: state.score };
    const payload = (await response.json()) as { save?: { bytesBase64?: string } } | null;
    if (!payload || !payload.save || !payload.save.bytesBase64) return { ok: false, frame: state.frame, score: state.score };
    const loaded = decodeSave(base64ToBytes(payload.save.bytesBase64));
    if (!loaded) return { ok: false, frame: state.frame, score: state.score };
    state = loaded;
    lastScore = state.score;
    log("info", "save restored: frame=" + state.frame + " score=" + state.score);
    return { ok: true, frame: state.frame, score: state.score };
  } catch {
    return { ok: false, frame: state.frame, score: state.score };
  }
}

async function saveReplay(name: string): Promise<{ ok: boolean; replayId: string; frames: number }> {
  if (!API || frames === 0) return { ok: false, replayId: "", frames };
  const payload = await post("/replay", {
    name: name || "run",
    seed,
    frames,
    inputs,
    digests,
    mods,
    startBytes: startSnapshot,
    renderer: renderer ? renderer.name : null,
  });
  const replayId = payload && typeof payload === "object" && "replayId" in payload ? String((payload as { replayId: unknown }).replayId) : "";
  if (replayId) savedReplayId = replayId;
  log("info", "replay saved: " + replayId + " frames=" + frames);
  return { ok: replayId !== "", replayId, frames };
}

function setCrt(value: boolean): boolean {
  crt = value;
  document.body.classList.toggle("crt", value);
  return crt;
}

// -------------------------------------------------------------------------------------------------
// Search playtest agent (row 2878): it plays through the same input path the player uses, looks for
// softlocks and unreachable gems, records the canvas to a video and attaches it to every finding.
// -------------------------------------------------------------------------------------------------

const agent: {
  active: boolean;
  strategy: "search" | "random";
  startedAt: number;
  startFrame: number;
  maxFrames: number;
  gems: number;
  lastProgressFrame: number;
  lastScore: number;
  gemFrames: number[];
  findings: { id: string; kind: string; frame: number; message: string; evidence: { video: string; atSeconds: number } }[];
  recorder: MediaRecorder | null;
  chunks: Blob[];
  report: Record<string, unknown> | null;
  rng: number;
} = { active: false, strategy: "search", startedAt: 0, startFrame: 0, maxFrames: 900, gems: 0, lastProgressFrame: 0, lastScore: 0, gemFrames: [], findings: [], recorder: null, chunks: [], report: null, rng: 12345 };

function rngNext(): number {
  agent.rng = (agent.rng * 1664525 + 1013904223) >>> 0;
  return agent.rng / 4294967296;
}

function targetGem(): { x: number; y: number } | null {
  let best: { x: number; y: number } | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const gem of state.gems) {
    if (gem.taken) continue;
    const distance = Math.abs(gem.x - state.playerX) + Math.abs(gem.y - state.playerY);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = { x: gem.x, y: gem.y };
    }
  }
  return best;
}

function rolloutScore(candidate: InputState): number {
  const copy = cloneState(state);
  try {
    for (let index = 0; index < 10; index += 1) step(copy, candidate);
  } catch {
    return -100000;
  }
  const target = targetGem();
  const distance = target ? Math.abs(target.x - copy.playerX) + Math.abs(target.y - copy.playerY) : Math.abs(LEVEL.goal.x - copy.playerX);
  return copy.score * 1000 - distance - copy.deaths * 500 + (copy.over ? 500 : 0);
}

function agentStep(): void {
  if (!agent.active) return;
  if (state.over || frames - agent.startFrame >= agent.maxFrames) {
    finishPlaytest();
    return;
  }
  if ((frames - agent.startFrame) % 4 === 0) {
    const target = targetGem();
    if (agent.strategy === "random") {
      input.left = rngNext() < 0.35;
      input.right = rngNext() < 0.45;
      input.jump = rngNext() < 0.2;
    } else if (target) {
      const options: InputState[] = [
        { left: target.x < state.playerX - 4, right: target.x > state.playerX + 4, jump: false, start: false },
        { left: target.x < state.playerX - 4, right: target.x > state.playerX + 4, jump: true, start: false },
        { left: false, right: false, jump: true, start: false },
        { left: true, right: false, jump: false, start: false },
        { left: false, right: true, jump: false, start: false },
      ];
      let best = options[0]!;
      let bestScore = Number.NEGATIVE_INFINITY;
      for (const option of options) {
        const score = rolloutScore(option);
        if (score > bestScore) {
          bestScore = score;
          best = option;
        }
      }
      input.left = best.left;
      input.right = best.right;
      input.jump = best.jump;
    }
  }
  if (state.score !== agent.lastScore) {
    agent.lastScore = state.score;
    agent.lastProgressFrame = frames;
    agent.gems += 1;
    agent.gemFrames.push(frames);
  }
  if (frames - agent.lastProgressFrame > 600 && !agent.findings.some((entry) => entry.kind === "softlock")) {
    agent.findings.push({ id: "softlock-" + frames, kind: "softlock", frame: frames, message: "No score or level progress for 600 frames (10 seconds); the agent is stuck near x=" + Math.round(state.playerX) + ".", evidence: { video: "gameplay.webm", atSeconds: Math.max(0, (frames - agent.startFrame) / 60) } });
    finishPlaytest();
  }
}

async function startPlaytest(args: { strategy?: string; maxFrames?: number }): Promise<unknown> {
  if (agent.active) return { ok: false, message: "A playtest is already running." };
  if (crashed) return { ok: false, message: "The game crashed before the playtest started." };
  state = createState(seed);
  frames = 0;
  digests.length = 0;
  inputs.length = 0;
  lastTime = 0;
  accumulator = 0;
  agent.active = true;
  agent.strategy = args.strategy === "random" ? "random" : "search";
  agent.startedAt = Date.now();
  agent.startFrame = 0;
  agent.maxFrames = Math.min(3600, Math.max(120, Number(args.maxFrames || 900)));
  agent.gems = 0;
  agent.lastProgressFrame = 0;
  agent.lastScore = 0;
  agent.gemFrames = [];
  agent.findings = [];
  agent.chunks = [];
  agent.report = null;
  agent.rng = 12345;
  input.left = false;
  input.right = false;
  input.jump = false;
  await music.enable();
  try {
    const stream = canvas.captureStream(30);
    const mimeType = MediaRecorder.isTypeSupported("video/webm;codecs=vp8") ? "video/webm;codecs=vp8" : "video/webm";
    agent.recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 240000 });
    agent.recorder.ondataavailable = (event) => { if (event.data.size > 0) agent.chunks.push(event.data); };
    agent.recorder.start(250);
  } catch (error) {
    log("warn", "canvas recording unavailable: " + (error instanceof Error ? error.message : String(error)));
  }
  log("info", "playtest started: strategy=" + agent.strategy + " maxFrames=" + agent.maxFrames);
  return { ok: true, strategy: agent.strategy, maxFrames: agent.maxFrames };
}

function stopRecorder(): Promise<Blob | null> {
  const recorder = agent.recorder;
  if (!recorder) return Promise.resolve(null);
  return new Promise((resolve) => {
    const finish = () => {
      const blob = new Blob(agent.chunks, { type: "video/webm" });
      agent.recorder = null;
      resolve(blob.size > 0 ? blob : null);
    };
    recorder.onstop = finish;
    try { recorder.stop(); } catch { finish(); }
  });
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result || "");
      resolve(text.includes(",") ? text.slice(text.indexOf(",") + 1) : text);
    };
    reader.readAsDataURL(blob);
  });
}

function recordAgentCrash(message: string): void {
  if (!agent.active) return;
  agent.findings.push({ id: "crash-" + frames, kind: "crash", frame: frames, message: "The game threw while the agent was playing: " + message.slice(0, 600), evidence: { video: "gameplay.webm", atSeconds: Math.max(0, (frames - agent.startFrame) / 60) } });
  void finishPlaytest();
}

async function finishPlaytest(): Promise<void> {
  if (!agent.active) return;
  agent.active = false;
  input.left = false;
  input.right = false;
  input.jump = false;
  const blob = await stopRecorder();
  const videoBase64 = blob ? await blobToBase64(blob) : "";
  const seconds = Math.max(0, (frames - agent.startFrame) / 60);
  if (state.over && state.score < state.gems.length) {
    for (const gem of state.gems) {
      if (gem.taken) continue;
      agent.findings.push({ id: "unreachable-" + gem.id, kind: "unreachable", frame: frames, message: "The level cleared without " + gem.id + " at x=" + gem.x + ", y=" + gem.y + "; the agent could not reach it.", evidence: { video: "gameplay.webm", atSeconds: Math.max(0, seconds - 2) } });
    }
  }
  // Difficulty balance (row 2878): every playtest reports how hard the run was, from deaths, clear time and the gap
  // between gem pickups, so a level that is too punishing, trivially short or unevenly paced shows up as a finding.
  {
    const gaps = agent.gemFrames.map((frame, index) => frame - (index > 0 ? agent.gemFrames[index - 1]! : 0));
    const longest = gaps.length > 0 ? Math.max(...gaps) : 0;
    const mean = gaps.length > 0 ? gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length : 0;
    const judgement = state.deaths >= 3 ? "too hard" : !state.over ? "not finished within the budget" : state.deaths === 0 && state.clearedFrame < agent.maxFrames * 0.25 ? "too easy" : gaps.length >= 3 && longest > mean * 3 ? "unevenly paced" : "balanced";
    agent.findings.push({
      id: "balance-" + frames,
      kind: "balance",
      frame: frames,
      message: "Difficulty " + judgement + ": " + state.deaths + " deaths, " + state.score + "/" + state.gems.length + " gems, " + (state.over ? "cleared in " + state.clearedFrame + " frames" : "not cleared in " + (frames - agent.startFrame) + " frames") + ", longest gap between gems " + longest + " frames (mean " + Math.round(mean) + ").",
      evidence: { video: "gameplay.webm", atSeconds: Math.max(0, seconds - 1) },
    });
  }
  const report = {
    version: 1,
    id: "playtest-" + Date.now().toString(36),
    strategy: agent.strategy,
    seed,
    frames: Math.max(1, frames),
    cleared: state.over,
    score: state.score,
    gemsTotal: state.gems.length,
    gemsCollected: state.score,
    framesToClear: state.over ? state.clearedFrame : null,
    gemFrames: agent.gemFrames,
    findings: agent.findings,
    video: { bytes: blob ? blob.size : 0, seconds: Math.round(seconds * 100) / 100 },
    startedAt: new Date(agent.startedAt).toISOString(),
    endedAt: new Date().toISOString(),
  };
  const saved = await post("/playtest", { report, videoBase64 });
  // Publish the report only after the Host has written report.json and the video, so the UI and
  // the agent's ordinary file tools never observe a half-saved playtest.
  agent.report = saved ? report : { ...report, saved: false };
  log("info", "playtest finished: cleared=" + state.over + " score=" + state.score + "/" + state.gems.length + " findings=" + agent.findings.length + " videoBytes=" + (blob ? blob.size : 0));
  if (!saved) log("warn", "playtest report was not saved by the Host");
}

async function captureScreenshots(): Promise<string[]> {
  const shots: string[] = [];
  for (let index = 0; index < 3; index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 350));
    try { shots.push(canvas.toDataURL("image/png")); } catch {}
  }
  return shots;
}

function measurePerformance(count: number): Promise<Record<string, unknown>> {
  const wanted = Math.max(30, Math.min(600, count));
  return new Promise((resolve) => {
    const times: number[] = [];
    let last = performance.now();
    const ticker = (now: number) => {
      times.push(Math.max(0, now - last));
      last = now;
      if (times.length < wanted) {
        requestAnimationFrame(ticker);
        return;
      }
      const memory = (performance as unknown as { memory?: { usedJSHeapSize?: number } }).memory;
      resolve({ renderer: renderer ? renderer.name : "unknown", frames: times.length, targetFps: 60, frameTimesMs: times, memoryBytes: memory && typeof memory.usedJSHeapSize === "number" ? memory.usedJSHeapSize : null });
    };
    requestAnimationFrame(ticker);
  });
}

function crash(): string {
  setTimeout(() => { throw new Error("Injected game crash (row 2845 proof)."); }, 0);
  return "crash scheduled";
}

// The WebAssembly physics kernel (dist/kernel.wasm, built from src/kernel.c) replaces the TypeScript body movement when it
// loads; the arithmetic is identical, so replay digests do not change. Without it (file://, no wasm toolchain) TypeScript runs.
void (async () => {
  try {
    const response = await fetch(new URL("./kernel.wasm", location.href));
    if (!response.ok) return;
    const module = await WebAssembly.instantiate(await response.arrayBuffer(), {});
    useKernel(module.instance.exports as unknown as PhysicsKernel);
    log("info", "physics backend: " + physicsBackend());
  } catch (error) {
    log("info", "physics backend: ts (" + String(error) + ")");
  }
})();

function status(): Record<string, unknown> {
  return {
    renderer: renderer ? renderer.name : null,
    physics: physicsBackend(),
    frames,
    digests: digests.length,
    frame: state.frame,
    score: state.score,
    onGround: state.onGround,
    digest: digest(state),
    lastDigest,
    restored,
    crt,
    mods,
    presentation: presentation.title,
    saveBackend: backend,
    saveCapacity: capacity,
    audio: music.status().state,
    apu: music.status(),
    fps,
    gamepad: typeof navigator.getGamepads === "function",
    webgpu: Boolean((navigator as unknown as { gpu?: unknown }).gpu),
    over: state.over,
    message: state.message,
    savedReplayId,
    api: Boolean(API),
    level: { name: LEVEL.name, width: LEVEL.width, height: LEVEL.height, tileSize: LEVEL.tileSize, digest: LEVEL_DIGEST, tiles: LEVEL.tiles.length, gems: LEVEL.gems.length },
    atlas: atlas ? { entries: Object.keys(atlas.entries).length, width: atlas.width, height: atlas.height } : null,
    accessibility: { palette: accessibility.palette, speed: accessibility.speed, captions: accessibility.captions, remap: accessibility.remap, pad: accessibility.pad },
    caption: captionNode ? captionNode.textContent : "",
    coop,
    players: coop ? 2 : 1,
    player2: { x: Math.round(state.p2X), y: Math.round(state.p2Y), score: state.p2Score },
    agent: agent.report ? { active: agent.active, report: agent.report } : { active: agent.active, findings: agent.findings.length },
    chip: CHIP,
  };
}

` + GAME_RUNTIME_BOOT_TEMPLATE;
