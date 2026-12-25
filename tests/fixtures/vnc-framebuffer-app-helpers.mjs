// Page and guest helpers of the VNC framebuffer real-app acceptance
// (tests/fixtures/vnc-framebuffer-real-app.mjs, specs/vnc-framebuffer-preview.md): the side pane's
// regions and groups as the user sees them, the Device screen pane's VNC form and viewer, and the
// pixel-for-pixel comparison of a viewer's canvas with QEMU's own screendump.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { waitFor } from "./desktop-acceptance-helpers.mjs";

export const countMatches = (text, pattern) => (text.match(pattern) ?? []).length;
/** The guest console ends at the UEFI shell prompt. */
export const atShellPrompt = (text) => `${text.trimEnd()} `.endsWith("Shell> ");

/** SHA-256 over the sorted "<sha256>  <relative path>" lines of every file under a directory. */
export async function directoryDigest(root) {
  const lines = [];
  const walk = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) lines.push(`${createHash("sha256").update(await readFile(path)).digest("hex")}  ${relative(root, path)}`);
    }
  };
  await walk(root);
  lines.sort();
  return { files: lines.length, sha256: createHash("sha256").update(`${lines.join("\n")}\n`).digest("hex") };
}

/** Every process of the launched Electron process group, with its --user-data-dir. */
export function electronProcesses(pid) {
  const pgid = execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim();
  return execFileSync("ps", ["-axo", "pid=,pgid=,command="], { encoding: "utf8" })
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line))
    .filter((match) => match && match[2] === pgid)
    .map((match) => ({ pid: Number(match[1]), userDataDir: /--user-data-dir=(\S+)/u.exec(match[3])?.[1] ?? null }));
}

/** Helpers bound to the app window, the QEMU guest and the run's report. */
export function createVncPaneDriver({ page, guest, report, directory }) {
  const shot = async (name) => {
    const file = join(directory, `${name}.png`);
    await page.screenshot({ path: file, timeout: 10_000 });
    return file;
  };
  const traceSince = async (offset) => (await guest.traceText()).slice(offset);
  const tabIdSuffix = (target) => `:vnc:${encodeURIComponent(target)}`;
  const viewerTab = (target) => page.locator(`[data-side-pane-tab-id$="${tabIdSuffix(target)}"]`).first();
  const viewer = (target) =>
    page.getByTestId("framebuffer-viewer").filter({ has: page.locator(`h2[title="${target}"]`) });
  const canvasOf = (target) => viewer(target).getByTestId("framebuffer-canvas");

  /** Tabs per group bar (split) or of the single tab strip, with the selected one, and the stored layout. */
  async function regionState() {
    return page.evaluate(() => {
      const read = (root) => ({
        tabs: [...root.querySelectorAll("[data-side-pane-tab-id]")].map((tab) => tab.getAttribute("data-side-pane-tab-id")),
        active: root.querySelector("[data-side-pane-tab-id][data-active]")?.getAttribute("data-side-pane-tab-id") ?? null,
        focused: root.hasAttribute("data-focused"),
      });
      const bars = [...document.querySelectorAll("[data-side-pane-group-bar]")];
      const groups = {};
      for (const bar of bars) groups[bar.getAttribute("data-side-pane-group-bar")] = read(bar);
      if (bars.length === 0) {
        const strip = document.querySelector("[data-side-pane-tabs-content]");
        if (strip) groups.single = read(strip);
      }
      let layout = null;
      try {
        layout = JSON.parse(localStorage.getItem("orvlet-side-pane-regions:v1") ?? "null");
      } catch {
        layout = "unreadable";
      }
      return { groups, layout };
    });
  }
  const short = (state) => ({
    layout: state.layout,
    groups: Object.fromEntries(
      Object.entries(state.groups).map(([region, group]) => [
        region,
        {
          ...group,
          tabs: group.tabs.map((id) => id.replace(/^([a-z-]+):.*:([^:]+:[^:]+)$/u, "$1…$2")),
          active: group.active?.replace(/^([a-z-]+):.*:([^:]+:[^:]+)$/u, "$1…$2") ?? null,
        },
      ]),
    ),
  });
  const regionOf = (state, suffix) =>
    Object.entries(state.groups).find(([, group]) => group.tabs.some((id) => id.endsWith(suffix)))?.[0] ?? null;
  const activeIn = (state, region) => state.groups[region]?.active ?? null;

  /** The viewer's canvas is on screen inside the group whose bar is given. */
  async function canvasInsideGroup(target, region) {
    const canvas = await canvasOf(target).boundingBox();
    const bar = await page.locator(`[data-side-pane-group-bar="${region}"]`).boundingBox();
    assert.ok(canvas && canvas.width > 0 && canvas.height > 0, `${target}: the canvas is on screen`);
    assert.ok(bar, `group ${region} is shown`);
    assert.ok(
      canvas.x >= bar.x - 1 && canvas.x + canvas.width <= bar.x + bar.width + 1 && canvas.y >= bar.y + bar.height - 1,
      `${target}: the canvas lies in group ${region} (${JSON.stringify({ canvas, bar })})`,
    );
    return { canvas, bar };
  }

  /** Opens the side pane add (+) menu and chooses an item; a click during the menu's close is retried. */
  async function chooseAddItem(item) {
    const trigger = page.locator("[data-side-pane-add-tab-trigger]").filter({ visible: true }).first();
    const entry = page.locator(`[data-side-pane-add-item="${item}"]`);
    for (let attempt = 1; ; attempt += 1) {
      await trigger.click();
      if (await entry.waitFor({ state: "visible", timeout: 3_000 }).then(() => true, () => false)) break;
      if (attempt === 3) throw new Error(`The add menu did not offer ${item}`);
      await page.keyboard.press("Escape");
      await delay(300);
    }
    await entry.click();
  }
  async function addDeviceScreenList() {
    await chooseAddItem("device-screen");
    await page.getByTestId("device-screen-list").filter({ visible: true }).waitFor({ timeout: 20_000 });
  }
  async function addBackgroundTasks() {
    await chooseAddItem("background-tasks");
  }
  async function connectFromList(host) {
    const form = page.getByTestId("vnc-connect-form").filter({ visible: true });
    assert.equal(await form.count(), 1, "exactly one visible VNC connect form");
    await form.getByTestId("vnc-host").fill(host);
    await form.getByTestId("vnc-port").fill(String(guest.port));
    await form.getByTestId("vnc-connect").click();
  }
  async function enterPassword(target, value) {
    const input = viewer(target).getByTestId("framebuffer-password");
    await input.waitFor({ timeout: 20_000 });
    await input.fill(value);
    await input.press("Enter");
  }
  async function waitLive(target, size) {
    await canvasOf(target).waitFor({ timeout: 20_000 });
    await waitFor(
      async () => (await viewer(target).getByTestId("framebuffer-status").innerText()).includes(size),
      `${target} live at ${size}`,
      30_000,
    );
  }

  // ── Pixel comparison against QEMU's screendump ──
  async function canvasDigest(target) {
    return canvasOf(target).evaluate(async (canvas) => {
      const { data, width, height } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
      const rgb = new Uint8Array(width * height * 3);
      let transparent = 0;
      for (let source = 0, destination = 0; source < data.length; source += 4, destination += 3) {
        rgb[destination] = data[source];
        rgb[destination + 1] = data[source + 1];
        rgb[destination + 2] = data[source + 2];
        if (data[source + 3] !== 255) transparent += 1;
      }
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", rgb));
      return { width, height, transparent, sha256: [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("") };
    });
  }
  async function canvasRgb(target) {
    const base64 = await canvasOf(target).evaluate((canvas) => {
      const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
      let binary = "";
      for (let index = 0; index < data.length; index += 4) {
        binary += String.fromCharCode(data[index], data[index + 1], data[index + 2]);
      }
      return btoa(binary);
    });
    return Buffer.from(base64, "base64");
  }
  /** Pauses the guest, waits for the viewer to settle and compares every pixel with QEMU's own image. */
  async function compareWithGuest(target, label) {
    const wasRunning = (await guest.status()) === "running";
    if (wasRunning) await guest.pause();
    try {
      const dump = await guest.screendump(label);
      let last;
      const end = Date.now() + 20_000;
      while (Date.now() < end) {
        last = await canvasDigest(target);
        if (last.width === dump.width && last.height === dump.height && last.sha256 === dump.sha256) break;
        await delay(250);
      }
      const result = {
        target,
        label,
        size: `${dump.width}x${dump.height}`,
        qemuScreendump: dump.file,
        qemuSha256: dump.sha256,
        canvasSha256: last.sha256,
        canvasSize: `${last.width}x${last.height}`,
        transparentPixels: last.transparent,
      };
      if (last.sha256 !== dump.sha256 || last.width !== dump.width || last.height !== dump.height) {
        if (last.width === dump.width && last.height === dump.height) {
          const rgb = await canvasRgb(target);
          let differing = 0;
          let box = null;
          for (let pixel = 0; pixel < dump.width * dump.height; pixel += 1) {
            const at = pixel * 3;
            if (rgb[at] !== dump.rgb[at] || rgb[at + 1] !== dump.rgb[at + 1] || rgb[at + 2] !== dump.rgb[at + 2]) {
              differing += 1;
              const x = pixel % dump.width;
              const y = Math.floor(pixel / dump.width);
              box = box
                ? { x0: Math.min(box.x0, x), y0: Math.min(box.y0, y), x1: Math.max(box.x1, x), y1: Math.max(box.y1, y) }
                : { x0: x, y0: y, x1: x, y1: y };
            }
          }
          result.differingPixels = differing;
          result.differingBox = box;
        }
        report.mismatch = result;
        await shot(`mismatch-${label}`);
        throw new Error(`${target}: the canvas does not equal QEMU's screendump (${JSON.stringify(result)})`);
      }
      return { ...result, differingPixels: 0 };
    } finally {
      if (wasRunning) await guest.resume();
    }
  }

  /** The client position over framebuffer pixel (x, y) of the letterboxed canvas. */
  async function clientPoint(target, { x, y }) {
    const geometry = await canvasOf(target).evaluate((canvas) => {
      const box = canvas.getBoundingClientRect();
      return { left: box.left, top: box.top, width: box.width, height: box.height, naturalWidth: canvas.width, naturalHeight: canvas.height };
    });
    const scale = Math.min(geometry.width / geometry.naturalWidth, geometry.height / geometry.naturalHeight);
    return {
      x: geometry.left + (geometry.width - geometry.naturalWidth * scale) / 2 + (x + 0.5) * scale,
      y: geometry.top + (geometry.height - geometry.naturalHeight * scale) / 2 + (y + 0.5) * scale,
    };
  }

  return {
    shot,
    traceSince,
    tabIdSuffix,
    viewerTab,
    viewer,
    canvasOf,
    regionState,
    short,
    regionOf,
    activeIn,
    canvasInsideGroup,
    chooseAddItem,
    addDeviceScreenList,
    addBackgroundTasks,
    connectFromList,
    enterPassword,
    waitLive,
    compareWithGuest,
    clientPoint,
  };
}
