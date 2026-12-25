// Kitty graphics protocol, wire level (specs/terminal-kitty-graphics.md, rows 2445 and 2447): splits the APC graphics
// sequences (`ESC _ G <control> ; <base64 payload> ESC \`) out of the terminal output stream and parses their control
// data. Pure and bounded: an oversized or malformed sequence is dropped, never buffered without limit and never thrown.
import { sanitizeTerminalPtyReply } from "@orvlet/shared/terminal-insertion";

const ESC = "\u001b";
const APC_START = `${ESC}_`;
const ST = `${ESC}\\`;

/** Longest APC graphics sequence kept (control data plus base64 payload). The protocol's chunks are 4 KiB each. */
export const KITTY_MAX_SEQUENCE_CHARS = 8 * 1024 * 1024;

export type KittyAction = "t" | "T" | "p" | "d" | "f" | "a" | "c" | "q";

export interface KittyCommand {
  action: KittyAction;
  /** Format: 24 RGB, 32 RGBA, 100 PNG. */
  format: 24 | 32 | 100;
  medium: "d" | "f" | "t" | "s";
  width: number;
  height: number;
  fileSize: number;
  fileOffset: number;
  imageId: number;
  imageNumber: number;
  placementId: number;
  compressed: boolean;
  more: boolean;
  quiet: 0 | 1 | 2;
  srcX: number;
  srcY: number;
  srcW: number;
  srcH: number;
  offsetX: number;
  offsetY: number;
  cols: number;
  rows: number;
  cursorPolicy: 0 | 1;
  zIndex: number;
  deleteSpec: string;
  parentImageId: number;
  parentPlacementId: number;
  relH: number;
  relV: number;
  /** Animation and frame keys that reuse letters (r, c, s, v, X, Y, z, x, y are interpreted by the action). */
  raw: Readonly<Record<string, string>>;
  /** Base64 text of the payload (not decoded here). */
  payload: string;
}

export type KittyStreamSegment = { kind: "text"; text: string } | { kind: "graphics"; body: string } | { kind: "dropped"; reason: "too-long" };

/**
 * Incremental splitter. `push` returns the output in order: ordinary text (APC graphics removed), complete graphics
 * sequences, and a marker when an oversized sequence was discarded. A sequence split across chunks is held (bounded by
 * `KITTY_MAX_SEQUENCE_CHARS`); other APC strings (not `G`) are passed through untouched.
 */
export class KittyStreamSplitter {
  private pending = "";
  private inGraphics = false;
  private discarding = false;

  constructor(private readonly maxChars: number = KITTY_MAX_SEQUENCE_CHARS) {}

  push(chunk: string): KittyStreamSegment[] {
    const out: KittyStreamSegment[] = [];
    let text = this.pending + chunk;
    this.pending = "";
    const emitText = (value: string) => {
      if (value) out.push({ kind: "text", text: value });
    };
    for (;;) {
      if (this.discarding) {
        const end = text.indexOf(ST);
        if (end < 0) {
          // Keep a possible partial terminator.
          this.pending = text.endsWith(ESC) ? ESC : "";
          return out;
        }
        this.discarding = false;
        text = text.slice(end + ST.length);
        continue;
      }
      if (this.inGraphics) {
        const end = text.indexOf(ST);
        if (end < 0) {
          if (text.length > this.maxChars) {
            this.inGraphics = false;
            this.discarding = true;
            out.push({ kind: "dropped", reason: "too-long" });
            this.pending = text.endsWith(ESC) ? ESC : "";
            return out;
          }
          this.pending = text;
          return out;
        }
        const body = text.slice(0, end);
        this.inGraphics = false;
        if (body.length > this.maxChars) out.push({ kind: "dropped", reason: "too-long" });
        else out.push({ kind: "graphics", body });
        text = text.slice(end + ST.length);
        continue;
      }
      const start = text.indexOf(APC_START);
      if (start < 0) {
        // A trailing ESC may begin `ESC _` in the next chunk.
        if (text.endsWith(ESC)) {
          emitText(text.slice(0, -1));
          this.pending = ESC;
        } else emitText(text);
        return out;
      }
      if (start + APC_START.length >= text.length) {
        emitText(text.slice(0, start));
        this.pending = text.slice(start);
        return out;
      }
      if (text[start + APC_START.length] !== "G") {
        // Some other APC string: leave it for the terminal.
        emitText(text.slice(0, start + APC_START.length));
        text = text.slice(start + APC_START.length);
        continue;
      }
      emitText(text.slice(0, start));
      text = text.slice(start + APC_START.length + 1);
      this.inGraphics = true;
    }
  }
}

const NUMBER_KEYS = new Set(["s", "v", "S", "O", "i", "I", "p", "x", "y", "w", "h", "X", "Y", "c", "r", "z", "P", "Q", "H", "V", "C", "m", "q", "f"]);
const MAX_INT = 2 ** 31 - 1;

function toInt(value: string | undefined, fallback = 0): number {
  if (value === undefined || !/^-?\d{1,10}$/u.test(value)) return fallback;
  const number = Number(value);
  return Number.isSafeInteger(number) && Math.abs(number) <= MAX_INT ? number : fallback;
}

/** Parses `key=value,key=value;payload`. Returns null when the control data is malformed. */
export function parseKittyCommand(body: string): KittyCommand | null {
  const semicolon = body.indexOf(";");
  const control = semicolon < 0 ? body : body.slice(0, semicolon);
  const payload = semicolon < 0 ? "" : body.slice(semicolon + 1);
  const raw: Record<string, string> = {};
  if (control.length > 0) {
    for (const part of control.split(",")) {
      const equals = part.indexOf("=");
      if (equals !== 1) return null;
      const key = part[0] as string;
      const value = part.slice(2);
      if (!/^[A-Za-z]$/u.test(key)) return null;
      if (NUMBER_KEYS.has(key) && !/^-?\d{1,10}$/u.test(value)) return null;
      raw[key] = value;
    }
  }
  const action = (raw.a ?? "t") as KittyAction;
  if (!["t", "T", "p", "d", "f", "a", "c", "q"].includes(action)) return null;
  const format = toInt(raw.f, 32);
  if (format !== 24 && format !== 32 && format !== 100) return null;
  const medium = (raw.t ?? "d") as KittyCommand["medium"];
  if (!["d", "f", "t", "s"].includes(medium)) return null;
  const quiet = toInt(raw.q, 0);
  return {
    action,
    format,
    medium,
    width: toInt(raw.s),
    height: toInt(raw.v),
    fileSize: toInt(raw.S),
    fileOffset: toInt(raw.O),
    imageId: toInt(raw.i),
    imageNumber: toInt(raw.I),
    placementId: toInt(raw.p),
    compressed: raw.o === "z",
    more: raw.m === "1",
    quiet: quiet === 1 || quiet === 2 ? quiet : 0,
    srcX: toInt(raw.x),
    srcY: toInt(raw.y),
    srcW: toInt(raw.w),
    srcH: toInt(raw.h),
    offsetX: toInt(raw.X),
    offsetY: toInt(raw.Y),
    cols: toInt(raw.c),
    rows: toInt(raw.r),
    cursorPolicy: toInt(raw.C) === 1 ? 1 : 0,
    zIndex: toInt(raw.z),
    deleteSpec: raw.d ?? "a",
    parentImageId: toInt(raw.P),
    parentPlacementId: toInt(raw.Q),
    relH: toInt(raw.H),
    relV: toInt(raw.V),
    raw,
    payload,
  };
}

/** The reply an application waits for: `ESC _ G i=<id>[,I=<n>][,p=<p>];OK|<CODE>:<message> ESC \`. */
export function formatKittyReply(ids: { imageId: number; imageNumber: number; placementId: number }, result: "OK" | { code: string; message: string }): string {
  const parts: string[] = [];
  if (ids.imageId) parts.push(`i=${ids.imageId}`);
  if (ids.imageNumber) parts.push(`I=${ids.imageNumber}`);
  if (ids.placementId) parts.push(`p=${ids.placementId}`);
  // Sanitize the payload before adding the two trusted framing sequences.
  const payload = `${parts.join(",")};${result === "OK" ? "OK" : `${result.code}:${result.message}`}`;
  const safe = sanitizeTerminalPtyReply(payload, "kitty-graphics").safePayload;
  return ESC + "_G" + safe + ST;
}
