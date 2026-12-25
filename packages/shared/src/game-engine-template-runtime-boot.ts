// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The generated game runtime's second half: error and crash reporting, the parent command protocol,
// input (with remapping), boot, atlas loading, version polling and the test/debug API. Concatenated
// after GAME_RUNTIME_TEMPLATE.
export const GAME_RUNTIME_BOOT_TEMPLATE = String.raw`;
window.addEventListener("error", (event) => {
  crashed = true;
  log("error", event.message, { crash: true, stack: event.error && event.error.stack ? String(event.error.stack) : "" });
  recordAgentCrash(event.message);
});
window.addEventListener("unhandledrejection", (event) => {
  crashed = true;
  log("error", "unhandled rejection: " + String(event.reason), { crash: true, stack: event.reason && event.reason.stack ? String(event.reason.stack) : "" });
  recordAgentCrash("unhandled rejection: " + String(event.reason));
});

// The app page owns this frame and speaks a tiny command protocol; the guest never reaches into it.
window.addEventListener("message", (event) => {
  const data = event.data as { type?: string; id?: string; command?: string; args?: Record<string, unknown> } | null;
  if (!data || data.type !== "orvlet-game-command" || typeof data.id !== "string") return;
  const reply = (result: unknown) => {
    const source = event.source as Window | null;
    if (source) source.postMessage({ type: "orvlet-game-result", id: data.id, result }, "*");
  };
  const args = data.args || {};
  switch (data.command) {
    case "status":
      reply(status());
      break;
    case "input":
      setAction(String(args.action || ""), Boolean(args.pressed));
      reply(status());
      break;
    case "save":
      void saveGame("auto").then(reply);
      break;
    case "load":
      void loadGame("auto").then(reply);
      break;
    case "setCrt":
      reply(setCrt(Boolean(args.value)));
      break;
    case "setAccessibility": {
      const next = args as Record<string, unknown>;
      if (next.remap && typeof next.remap === "object") accessibility.remap = { ...accessibility.remap, ...(next.remap as typeof accessibility.remap) };
      if (next.pad && typeof next.pad === "object") accessibility.pad = { ...accessibility.pad, ...(next.pad as typeof accessibility.pad) };
      if (typeof next.palette === "string" && ["default", "deuteranopia", "protanopia", "tritanopia", "high-contrast"].includes(next.palette)) accessibility.palette = next.palette as typeof accessibility.palette;
      if (typeof next.speed === "number") accessibility.speed = Math.max(0.25, Math.min(4, next.speed));
      if (typeof next.captions === "boolean") accessibility.captions = next.captions;
      applyAccessibility();
      reply(status());
      break;
    }
    case "setCoop":
      coop = Boolean(args.value);
      reply(status());
      break;
    case "enableAudio":
      void music.enable().then(reply);
      break;
    case "apu":
      reply(music.status());
      break;
    case "renderApu": {
      const seconds = Math.max(0.05, Math.min(5, Number(args.seconds || 1)));
      reply(music.renderSeconds(seconds));
      break;
    }
    case "playtest":
      void startPlaytest({ strategy: String(args.strategy || "search"), maxFrames: Number(args.maxFrames || 900) }).then(reply);
      break;
    case "screenshots":
      void captureScreenshots().then(reply);
      break;
    case "performance":
      void measurePerformance(Number(args.frames || 180)).then(reply);
      break;
    case "saveReplay":
      void saveReplay(String(args.name || "manual")).then(reply);
      break;
    case "crash":
      reply(crash());
      break;
    case "tick":
      for (let index = 0; index < Math.min(Number(args.count || 1), 10000); index += 1) tick();
      reply(status());
      break;
    default:
      reply(null);
  }
});
window.addEventListener("pointerdown", () => { if (!music.status().state || music.status().state === "not-started") void music.enable(); }, { once: true });
window.addEventListener("keydown", () => { if (!music.status().state || music.status().state === "not-started") void music.enable(); }, { once: true });

function actionForKey(key: string): "left" | "right" | "jump" | "start" | null {
  if (key === accessibility.remap.left) return "left";
  if (key === accessibility.remap.right) return "right";
  if (key === accessibility.remap.jump) return "jump";
  if (key === accessibility.remap.start) return "start";
  return null;
}

window.addEventListener("keydown", (event) => {
  const action = actionForKey(event.key);
  if (action) setAction(action, true);
  if (event.key.startsWith("Arrow") || event.key === " ") event.preventDefault();
});
window.addEventListener("keyup", (event) => {
  const action = actionForKey(event.key);
  if (action) setAction(action, false);
});

function pollGamepad(): void {
  if (typeof navigator.getGamepads !== "function") return;
  const pads = navigator.getGamepads();
  let left = false;
  let right = false;
  let jump = false;
  let start = false;
  for (const pad of pads) {
    if (!pad) continue;
    const axis = pad.axes[0] || 0;
    left = left || axis < -0.35 || Boolean(pad.buttons[accessibility.pad.left] && pad.buttons[accessibility.pad.left]!.pressed);
    right = right || axis > 0.35 || Boolean(pad.buttons[accessibility.pad.right] && pad.buttons[accessibility.pad.right]!.pressed);
    jump = jump || Boolean(pad.buttons[accessibility.pad.jump] && pad.buttons[accessibility.pad.jump]!.pressed);
    start = start || Boolean(pad.buttons[accessibility.pad.start] && pad.buttons[accessibility.pad.start]!.pressed);
    // Second controller / second player on a shared pad: axes 2 and 3 plus a face button.
    if (coop && pads.length > 1) {
      const second = pads[1];
      if (second) {
        const secondAxis = second.axes[0] || 0;
        if (secondAxis < -0.35) input2.left = true;
        if (secondAxis > 0.35) input2.right = true;
        if (second.buttons[0] && second.buttons[0].pressed) input2.jump = true;
      }
    }
  }
  if (left || right || jump || start) {
    input.left = left;
    input.right = right;
    input.jump = jump;
    input.start = start;
  }
}

async function fetchVersion(): Promise<{ generation?: number; buildId?: string } | null> {
  if (!API) return null;
  try {
    const response = await fetch(API + "/version", { cache: "no-store" });
    return response.ok ? ((await response.json()) as { generation?: number; buildId?: string }) : null;
  } catch {
    return null;
  }
}

async function boot(): Promise<void> {
  document.body.classList.toggle("crt", crt);
  applyAccessibility();
  await loadMods();
  applyPresentation();
  const loaded = await loadGame("auto");
  restored = loaded.ok;
  startSnapshot = bytesToBase64(encodeSave(state));
  if (loaded.ok) noteNode.textContent = "Restored frame " + loaded.frame + " with score " + loaded.score + ".";
  try {
    renderer = await chooseRenderer();
    await loadAtlas(renderer);
  } catch (error) {
    crashed = true;
    noteNode.textContent = "Renderer failed: " + (error instanceof Error ? error.message : String(error));
    log("error", noteNode.textContent, { crash: true });
    return;
  }
  emit("start", { seed });
  const buildAtBoot = await fetchVersion();
  const buildGeneration = buildAtBoot && typeof buildAtBoot.generation === "number" ? buildAtBoot.generation : 0;
  if (API) {
    setInterval(async () => {
      const current = await fetchVersion();
      if (current && typeof current.generation === "number" && buildGeneration > 0 && current.generation !== buildGeneration) {
        location.reload();
      }
    }, 1000);
  }
  window.addEventListener("pagehide", () => { if (frames > 0) void saveReplay("auto"); });
  const padTimer = setInterval(pollGamepad, 33);
  window.addEventListener("pagehide", () => clearInterval(padTimer));
  requestAnimationFrame(animate);
  void postState();
}

(window as unknown as { __orvletGame: unknown }).__orvletGame = {
  status,
  input: (action: string, pressed: boolean) => { setAction(action, pressed); return status(); },
  tick: (count: number) => { for (let index = 0; index < Math.min(count, 10000); index += 1) tick(); return status(); },
  save: (slot: string) => saveGame(slot || "auto"),
  load: (slot: string) => loadGame(slot || "auto"),
  powerCycle: async () => { await saveGame("auto"); location.reload(); return true; },
  saveReplay,
  setCrt,
  setAccessibility: (next: Record<string, unknown>) => {
    if (next.remap && typeof next.remap === "object") accessibility.remap = { ...accessibility.remap, ...(next.remap as typeof accessibility.remap) };
    if (next.pad && typeof next.pad === "object") accessibility.pad = { ...accessibility.pad, ...(next.pad as typeof accessibility.pad) };
    if (typeof next.palette === "string" && ["default", "deuteranopia", "protanopia", "tritanopia", "high-contrast"].includes(next.palette)) accessibility.palette = next.palette as typeof accessibility.palette;
    if (typeof next.speed === "number") accessibility.speed = Math.max(0.25, Math.min(4, next.speed));
    if (typeof next.captions === "boolean") accessibility.captions = next.captions;
    applyAccessibility();
    return status();
  },
  setCoop: (value: boolean) => { coop = value; return status(); },
  enableAudio: () => music.enable(),
  apu: () => music.status(),
  renderApu: (seconds: number) => music.renderSeconds(seconds),
  playtest: (strategy: string, maxFrames: number) => startPlaytest({ strategy, maxFrames }),
  screenshots: () => captureScreenshots(),
  performance: (frames: number) => measurePerformance(frames),
  crash,
  scene: LEVEL,
  world: WORLD,
};

void boot();
`;
