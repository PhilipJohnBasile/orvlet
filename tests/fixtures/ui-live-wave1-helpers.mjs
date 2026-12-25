// Shared helpers for Wave 1 live-Electron acceptance fixtures (PNG encoding/pixel verification,
// InteractiveAnswer* fixture payload loader, and Radix Select keyboard accessibility driver).
import { readFile } from "node:fs/promises";
import { deflateSync, inflateSync } from "node:zlib";
import { assert, waitFor } from "./trd-real-app-common.mjs";

export const HAN_OR_BROKEN_DASH = /[\p{Script=Han}]|——/u;

/** Builds a minimal uncompressed-filter RGB PNG from a pixel function (no external dependencies). */
export function makePng(width, height, colorAt) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x += 1) {
      const off = y * stride + 1 + x * 3;
      const [r, g, b] = colorAt(x, y);
      raw[off] = r;
      raw[off + 1] = g;
      raw[off + 2] = b;
    }
  }
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/** Decodes an 8-bit RGB or RGBA PNG (filter types 0-4) so we can verify actual redacted pixels. */
export function decodePngPixels(buffer) {
  assert.equal(buffer.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "valid PNG signature");
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idatParts = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === "IDAT") {
      idatParts.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  assert.ok(bpp > 0 && width > 0 && height > 0, `unsupported PNG format colorType=${colorType} ${width}x${height}`);
  const inflated = inflateSync(Buffer.concat(idatParts));
  const rowBytes = width * bpp;
  const out = Buffer.alloc(height * rowBytes);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };
  for (let y = 0; y < height; y += 1) {
    const filter = inflated[y * (rowBytes + 1)];
    const srcStart = y * (rowBytes + 1) + 1;
    const dstStart = y * rowBytes;
    for (let i = 0; i < rowBytes; i += 1) {
      const x = inflated[srcStart + i];
      const a = i >= bpp ? out[dstStart + i - bpp] : 0;
      const b = y > 0 ? out[dstStart - rowBytes + i] : 0;
      const c = y > 0 && i >= bpp ? out[dstStart - rowBytes + i - bpp] : 0;
      let v = x;
      if (filter === 1) v = (x + a) & 0xff;
      else if (filter === 2) v = (x + b) & 0xff;
      else if (filter === 3) v = (x + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) v = (x + paeth(a, b, c)) & 0xff;
      out[dstStart + i] = v;
    }
  }
  return {
    width,
    height,
    bpp,
    pixel(px, py) {
      const idx = (py * width + px) * bpp;
      return [out[idx], out[idx + 1], out[idx + 2]];
    },
  };
}

/** Builds a markdown assistant answer containing all five converted InteractiveAnswer* cards (#3490). */
export async function loadInteractiveAnswerMarkdown() {
  const formFixture = (await readFile(new URL("./interactive-answer-forms.jsonl", import.meta.url), "utf8")).trim().split("\n")[0];
  const diagramFixture = (await readFile(new URL("./interactive-answer-diagram-row1466.jsonl", import.meta.url), "utf8")).trim();
  const sceneFixture = (await readFile(new URL("./interactive-answer-scene.jsonl", import.meta.url), "utf8")).trim();
  const splitFixture = (await readFile(new URL("./interactive-answer-split.jsonl", import.meta.url), "utf8")).trim();
  const toolFixture = JSON.stringify({
    id: "picker",
    type: "tool",
    title: "Wave 1 Picker",
    state: [{ name: "size", value: "Small" }],
    root: {
      kind: "stack",
      children: [{ kind: "select", label: "Size", bind: "size", options: ["Small", "Large"] }],
    },
  });
  return [
    "Here are the five interactive answer cards:",
    "",
    "```orvlet-ui", formFixture, "```", "",
    "```orvlet-ui", toolFixture, "```", "",
    "```orvlet-ui", diagramFixture, "```", "",
    "```orvlet-ui", sceneFixture, "```", "",
    "```orvlet-ui", splitFixture, "```", "",
    "ROW3490_READY",
  ].join("\n");
}

/** Exercises a Radix SelectTrigger exclusively with keyboard: open, ArrowDown/Up, Enter, focus return, Escape. */
export async function exerciseRadixSelectKeyboard(page, trigger, label) {
  await trigger.scrollIntoViewIfNeeded();
  await trigger.focus();
  const beforeText = (await trigger.innerText()).trim();
  assert.equal(await trigger.getAttribute("role"), "combobox", `${label}: trigger role must be combobox`);
  assert.equal(await trigger.getAttribute("aria-expanded"), "false", `${label}: starts collapsed`);

  await trigger.press("Enter");
  const listbox = page.locator('[data-slot="select-content"][data-state="open"]').last();
  await listbox.waitFor({ timeout: 5_000 });
  assert.equal(await trigger.getAttribute("aria-expanded"), "true", `${label}: opens on Enter`);
  const options = await listbox.getByRole("option").allInnerTexts();
  assert.ok(options.length >= 2, `${label}: expected >= 2 options, got ${JSON.stringify(options)}`);

  // Wait for Radix Select to focus the currently selected option before sending a single Arrow key.
  const activeOptionText = () =>
    page.evaluate(() => {
      const el = document.activeElement;
      return el?.getAttribute("role") === "option" ? (el.textContent ?? "").trim() : "";
    });
  const activeBefore = await waitFor(async () => (await activeOptionText()) || false, `${label}: focused option on open`, 5_000);
  const isAtLast = activeBefore === options.at(-1)?.trim();
  await page.keyboard.press(isAtLast ? "ArrowUp" : "ArrowDown");
  const activeAfter = await waitFor(
    async () => {
      const current = await activeOptionText();
      return current && current !== activeBefore ? current : false;
    },
    `${label}: focused option moves after Arrow key`,
    5_000,
  );
  await page.keyboard.press("Enter");
  await listbox.waitFor({ state: "hidden", timeout: 5_000 });
  assert.equal(await trigger.getAttribute("aria-expanded"), "false", `${label}: closes after Enter`);
  const afterText = (await trigger.innerText()).trim();
  assert.notEqual(afterText, beforeText, `${label}: keyboard Arrow+Enter selection did not change value (${beforeText})`);
  const focusedAfterSelect = await waitFor(
    async () => trigger.evaluate((el) => document.activeElement === el),
    `${label}: focus return after Enter`,
    1_500,
  ).catch(async () => {
    const activeInfo = await page.evaluate(() => {
      const a = document.activeElement;
      return a ? { tag: a.tagName, role: a.getAttribute("role"), testId: a.getAttribute("data-testid"), id: a.id, text: (a.textContent ?? "").trim().slice(0, 60) } : null;
    });
    throw new Error(`${label}: focus did not return to trigger after Enter selection; activeElement=${JSON.stringify(activeInfo)}`);
  });
  assert.equal(focusedAfterSelect, true);

  await trigger.press("Space");
  await listbox.waitFor({ timeout: 5_000 });
  await page.keyboard.press("Escape");
  await listbox.waitFor({ state: "hidden", timeout: 5_000 });
  assert.equal(await trigger.getAttribute("aria-expanded"), "false", `${label}: closes on Escape`);
  assert.equal((await trigger.innerText()).trim(), afterText, `${label}: Escape preserves current value`);
  const focusedAfterEscape = await waitFor(
    async () => trigger.evaluate((el) => document.activeElement === el),
    `${label}: focus return after Escape`,
    1_500,
  ).catch(async () => {
    const activeInfo = await page.evaluate(() => {
      const a = document.activeElement;
      return a ? { tag: a.tagName, role: a.getAttribute("role"), testId: a.getAttribute("data-testid"), id: a.id, text: (a.textContent ?? "").trim().slice(0, 60) } : null;
    });
    throw new Error(`${label}: focus did not return to trigger after Escape; activeElement=${JSON.stringify(activeInfo)}`);
  });
  assert.equal(focusedAfterEscape, true);
  return { beforeText, activeBefore, activeAfter, afterText, optionsCount: options.length };
}
