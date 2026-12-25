// specs/tui.md, "Inline image previews": Kitty graphics and Sixel encoders.
import type { RgbaImage } from "./terminal-image-png.js";

const ESC = "\u001b";
const KITTY_CHUNK = 4096;
const SIXEL_LEVELS = [0, 85, 170, 255] as const;

export function kittySequence(image: RgbaImage, cols: number, rows: number): string {
  const rgb = Buffer.alloc(image.width * image.height * 3);
  for (let i = 0; i < image.width * image.height; i++) {
    const a = image.rgba[i * 4 + 3]!;
    for (let c = 0; c < 3; c++) rgb[i * 3 + c] = Math.round(image.rgba[i * 4 + c]! * a / 255);
  }
  const b64 = rgb.toString("base64");
  const control = `a=T,q=2,f=24,s=${image.width},v=${image.height},c=${cols},r=${rows},C=1`;
  let out = "";
  for (let at = 0; at === 0 || at < b64.length; at += KITTY_CHUNK) {
    const more = at + KITTY_CHUNK < b64.length ? 1 : 0;
    out += `${ESC}_G${at === 0 ? control + "," : ""}m=${more};${b64.slice(at, at + KITTY_CHUNK)}${ESC}\\`;
  }
  return out;
}

const nearestLevel = (v: number) => Math.round(v / 85);

export function sixelSequence(image: RgbaImage): string {
  const index = (i: number) => image.rgba[i * 4 + 3]! < 128 ? -1
    : nearestLevel(image.rgba[i * 4]!) * 16 + nearestLevel(image.rgba[i * 4 + 1]!) * 4 + nearestLevel(image.rgba[i * 4 + 2]!);
  const indexes = Array.from({ length: image.width * image.height }, (_, i) => index(i));
  const used = [...new Set(indexes)].filter((n) => n >= 0).sort((a, b) => a - b);
  let out = `${ESC}P0;1;0q"1;1;${image.width};${image.height}`;
  for (const n of used) {
    const pct = [n >> 4, (n >> 2) & 3, n & 3].map((l) => Math.round(SIXEL_LEVELS[l]! * 100 / 255));
    out += `#${n};2;${pct.join(";")}`;
  }
  for (let top = 0; top < image.height; top += 6) {
    const colors = used.filter((n) => indexes.slice(top * image.width, Math.min(image.height, top + 6) * image.width).includes(n));
    colors.forEach((n, k) => {
      let line = "", run = 0, prev = "";
      const flush = () => { line += run >= 4 ? `!${run}${prev}` : prev.repeat(run); run = 0; };
      for (let x = 0; x < image.width; x++) {
        let bits = 0;
        for (let r = 0; r < 6 && top + r < image.height; r++) if (indexes[(top + r) * image.width + x] === n) bits |= 1 << r;
        const ch = String.fromCharCode(63 + bits);
        if (ch === prev) run++;
        else { if (run) flush(); prev = ch; run = 1; }
      }
      flush();
      out += `#${n}${line}${k < colors.length - 1 ? "$" : ""}`;
    });
    if (top + 6 < image.height) out += "-";
  }
  return out + `${ESC}\\`;
}
