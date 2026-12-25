/* eslint-disable max-lines -- One protocol state machine: images, frames, placements, deletion and quotas share one store and its invariants. */
// Kitty graphics protocol, state and rules (specs/terminal-kitty-graphics.md, rows 2445 and 2447): images with
// animation frames, placements (absolute and relative), deletion, chunked transmission, quotas and refusals. Pure:
// decoding, inflating and file reads are injected, so the whole protocol is testable without a DOM or a terminal.
import { formatKittyReply, type KittyCommand } from "./kittyGraphicsProtocol.js";

/** Refusals that keep a hostile program from allocating without bound. */
export const KITTY_LIMITS = {
  /** Largest edge of one image or frame, in pixels. */
  maxEdge: 10_000,
  /** Pixels in one image or frame (RGBA: 4 bytes each). */
  maxPixels: 16 * 1024 * 1024,
  /** Decoded bytes of all images and frames together; the least recently used image is evicted past it. */
  maxTotalBytes: 320 * 1024 * 1024,
  /** Bytes accumulated for one chunked transmission (base64 decoded). */
  maxTransmissionBytes: 96 * 1024 * 1024,
  maxFramesPerImage: 256,
  maxPlacements: 4096,
  maxImages: 4096,
  /** Largest file read for a file-based transmission. */
  maxFileBytes: 96 * 1024 * 1024,
} as const;

export interface DecodedImage {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export interface KittyGraphicsServices {
  decodePng(bytes: Uint8Array): Promise<DecodedImage | null>;
  /** zlib-inflates; returns null when the output would exceed `maxBytes` or the data is invalid. */
  inflate(bytes: Uint8Array, maxBytes: number): Promise<Uint8Array | null>;
  readFile(request: { path: string; medium: "f" | "t"; offset: number; size: number }): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; error: string }>;
  decodeBase64(text: string): Uint8Array | null;
}

export interface KittyFrame {
  rgba: Uint8Array;
  /** Milliseconds this frame is shown; 0 means "as soon as possible" (kitty treats it as 40 ms). */
  gap: number;
}

export interface KittyImage {
  id: number;
  number: number;
  width: number;
  height: number;
  frames: KittyFrame[];
  bytes: number;
  lastUsed: number;
  /** Animation: 1 stopped, 2 waiting for frames, 3 running. */
  animationState: 1 | 2 | 3;
  currentFrame: number;
  /** Loops left; 0 means forever. */
  loops: number;
}

export interface KittyPlacement {
  /** Internal unique key. */
  key: number;
  imageId: number;
  placementId: number;
  /** Cursor cell where it was placed (absolute buffer row, 0-based column). */
  row: number;
  col: number;
  srcX: number;
  srcY: number;
  srcW: number;
  srcH: number;
  offsetX: number;
  offsetY: number;
  /** Cells covered; resolved at placement time from the image size and cell size when the command gave 0. */
  cols: number;
  rows: number;
  zIndex: number;
  parent?: { imageId: number; placementId: number; h: number; v: number };
}

export interface KittyCursorContext {
  row: number;
  col: number;
  cellWidth: number;
  cellHeight: number;
  bufferCols: number;
}

export interface KittyOutcome {
  replies: string[];
  /** The visible state changed (placements or frames): the overlay should redraw. */
  changed: boolean;
  /** Cells the cursor moves over after a display, unless the command said not to move it. */
  advance?: { cols: number; rows: number };
}

interface Transmission {
  command: KittyCommand;
  chunks: string[];
  chars: number;
}

function codeError(code: string, message: string) {
  return { code, message } as const;
}

export class KittyGraphicsStore {
  readonly images = new Map<number, KittyImage>();
  readonly placements = new Map<number, KittyPlacement>();
  private transmission: Transmission | null = null;
  private nextKey = 1;
  private nextAutoImageId = 2_147_000_000;
  private clock = 0;

  constructor(private readonly services: KittyGraphicsServices) {}

  get totalBytes(): number {
    let sum = 0;
    for (const image of this.images.values()) sum += image.bytes;
    return sum;
  }

  /** Executes one command. Never throws: every failure becomes an error reply (or silence under `q=2`). */
  async handle(command: KittyCommand, cursor: KittyCursorContext): Promise<KittyOutcome> {
    const outcome: KittyOutcome = { replies: [], changed: false };
    try {
      await this.execute(command, cursor, outcome);
    } catch {
      this.finish(command, outcome, codeError("EINVAL", "The command could not be processed."));
    }
    return outcome;
  }

  private reply(command: KittyCommand, outcome: KittyOutcome, imageId: number, result: "OK" | { code: string; message: string }) {
    if (!command.imageId && !command.imageNumber) return;
    if (command.quiet === 2 || (command.quiet === 1 && result === "OK")) return;
    outcome.replies.push(formatKittyReply({ imageId, imageNumber: command.imageNumber, placementId: command.placementId }, result));
  }

  private finish(command: KittyCommand, outcome: KittyOutcome, result: "OK" | { code: string; message: string }, imageId = command.imageId) {
    this.reply(command, outcome, imageId, result);
  }

  private async execute(rawCommand: KittyCommand, cursor: KittyCursorContext, outcome: KittyOutcome): Promise<void> {
    let command = rawCommand;
    // Chunked data: the first chunk's keys apply to the whole transmission; later chunks carry `m` (and `q`).
    if (this.transmission || (rawCommand.more && (rawCommand.action === "t" || rawCommand.action === "T" || rawCommand.action === "f"))) {
      const collected = this.collect(rawCommand, outcome);
      if (!collected) return;
      command = collected;
    }
    switch (command.action) {
      case "q":
        // A query answers whether the image could be received, and stores nothing.
        return this.query(command, outcome);
      case "t":
      case "T":
        return this.transmit(command, cursor, outcome);
      case "p":
        return this.put(command, cursor, outcome);
      case "d":
        outcome.changed = this.remove(command, cursor);
        return;
      case "f":
        return this.frame(command, outcome);
      case "a":
        return this.animate(command, outcome);
      case "c":
        return this.compose(command, outcome);
    }
  }

  /** Accumulates chunks; returns the whole command once the last chunk arrived, null while more are expected. */
  private collect(command: KittyCommand, outcome: KittyOutcome): KittyCommand | null {
    const current = this.transmission;
    if (!current) {
      if (command.medium !== "d") {
        this.finish(command, outcome, codeError("EINVAL", "Only direct transmissions are chunked."));
        return null;
      }
      this.transmission = { command, chunks: [command.payload], chars: command.payload.length };
      return null;
    }
    current.chunks.push(command.payload);
    current.chars += command.payload.length;
    if (current.chars * 0.75 > KITTY_LIMITS.maxTransmissionBytes) {
      this.transmission = null;
      this.finish(current.command, outcome, codeError("ENOMEM", "The image data is too large."));
      return null;
    }
    if (command.more) return null;
    this.transmission = null;
    return { ...current.command, more: false, payload: current.chunks.join("") };
  }

  // ----- transmission ---------------------------------------------------------------------------------------------

  private async query(command: KittyCommand, outcome: KittyOutcome) {
    const decoded = await this.decodePixels(command, command.payload);
    this.finish(command, outcome, "error" in decoded ? decoded.error : "OK");
  }

  private async transmit(effective: KittyCommand, cursor: KittyCursorContext, outcome: KittyOutcome) {
    const decoded = await this.decodePixels(effective, effective.payload);
    if ("error" in decoded) {
      this.finish(effective, outcome, decoded.error);
      return;
    }
    const imageId = this.assignImageId(effective);
    this.store(imageId, effective.imageNumber, decoded.image);
    outcome.changed = true;
    this.finish(effective, outcome, "OK", imageId);
    if (effective.action === "T") this.display(effective, imageId, cursor, outcome);
  }

  private assignImageId(command: KittyCommand): number {
    if (command.imageId) return command.imageId;
    if (command.imageNumber) {
      for (const image of this.images.values()) if (image.number === command.imageNumber) this.removeImage(image.id);
      return this.nextAutoImageId++;
    }
    return this.nextAutoImageId++;
  }

  private store(id: number, number: number, decoded: DecodedImage) {
    this.removeImage(id);
    const bytes = decoded.rgba.byteLength;
    this.images.set(id, {
      id,
      number,
      width: decoded.width,
      height: decoded.height,
      frames: [{ rgba: decoded.rgba, gap: 0 }],
      bytes,
      lastUsed: ++this.clock,
      animationState: 1,
      currentFrame: 1,
      loops: 0,
    });
    this.evict(id);
  }

  private evict(keep: number) {
    while ((this.totalBytes > KITTY_LIMITS.maxTotalBytes || this.images.size > KITTY_LIMITS.maxImages) && this.images.size > 1) {
      let oldest: KittyImage | undefined;
      for (const image of this.images.values()) {
        if (image.id !== keep && (!oldest || image.lastUsed < oldest.lastUsed)) oldest = image;
      }
      if (!oldest) return;
      this.removeImage(oldest.id);
    }
  }

  private removeImage(id: number) {
    this.images.delete(id);
    for (const [key, placement] of this.placements) if (placement.imageId === id) this.placements.delete(key);
  }

  /** Decodes a transmission's payload into RGBA, refusing anything over the limits before it is allocated. */
  private async decodePixels(command: KittyCommand, base64: string): Promise<{ image: DecodedImage } | { error: { code: string; message: string } }> {
    let bytes: Uint8Array | null;
    if (command.medium === "f" || command.medium === "t") {
      const path = this.services.decodeBase64(base64);
      if (!path || path.length === 0 || path.length > 4096) return { error: codeError("EINVAL", "The file path is not valid.") };
      const read = await this.services.readFile({
        path: new TextDecoder().decode(path),
        medium: command.medium,
        offset: command.fileOffset,
        size: command.fileSize,
      });
      if (!read.ok) return { error: codeError("EPERM", read.error) };
      bytes = read.bytes;
    } else if (command.medium === "s") {
      return { error: codeError("ENOTSUP", "Shared memory is not supported.") };
    } else {
      bytes = this.services.decodeBase64(base64);
      if (!bytes) return { error: codeError("EINVAL", "The payload is not valid base64.") };
    }
    if (bytes.byteLength > KITTY_LIMITS.maxFileBytes) return { error: codeError("ENOMEM", "The image data is too large.") };
    if (command.format === 100) {
      if (command.compressed) {
        bytes = await this.services.inflate(bytes, KITTY_LIMITS.maxFileBytes);
        if (!bytes) return { error: codeError("EINVAL", "The compressed data is not valid or too large.") };
      }
      const png = await this.services.decodePng(bytes);
      if (!png) return { error: codeError("EBADPNG", "The PNG could not be decoded.") };
      return this.checkedImage(png.width, png.height, png.rgba);
    }
    const { width, height } = command;
    const channels = command.format === 24 ? 3 : 4;
    const size = this.pixelBudget(width, height);
    if (size === null) return { error: codeError("ENOMEM", "The image is too large.") };
    const expected = size * channels;
    if (command.compressed) {
      bytes = await this.services.inflate(bytes, expected);
      if (!bytes) return { error: codeError("EINVAL", "The compressed data is not valid or too large.") };
    }
    if (bytes.byteLength !== expected) return { error: codeError("EINVAL", "The data does not match the width and height.") };
    if (channels === 4) return this.checkedImage(width, height, bytes);
    const rgba = new Uint8Array(size * 4);
    for (let source = 0, target = 0; source < expected; source += 3, target += 4) {
      rgba[target] = bytes[source] as number;
      rgba[target + 1] = bytes[source + 1] as number;
      rgba[target + 2] = bytes[source + 2] as number;
      rgba[target + 3] = 255;
    }
    return { image: { width, height, rgba } };
  }

  private pixelBudget(width: number, height: number): number | null {
    if (width < 1 || height < 1 || width > KITTY_LIMITS.maxEdge || height > KITTY_LIMITS.maxEdge) return null;
    const pixels = width * height;
    return pixels > KITTY_LIMITS.maxPixels ? null : pixels;
  }

  private checkedImage(width: number, height: number, rgba: Uint8Array) {
    if (this.pixelBudget(width, height) === null) return { error: codeError("ENOMEM", "The image is too large.") } as const;
    if (rgba.byteLength !== width * height * 4) return { error: codeError("EINVAL", "The decoded image has the wrong size.") } as const;
    return { image: { width, height, rgba } };
  }

  // ----- placement ------------------------------------------------------------------------------------------------

  private async put(command: KittyCommand, cursor: KittyCursorContext, outcome: KittyOutcome) {
    const image = this.lookup(command);
    if (!image) {
      this.finish(command, outcome, codeError("ENOENT", "No such image."));
      return;
    }
    if (command.parentImageId && !this.parentExists(command)) {
      this.finish(command, outcome, codeError("ENOPARENT", "The parent placement does not exist."));
      return;
    }
    this.display(command, image.id, cursor, outcome);
    this.finish(command, outcome, "OK", image.id);
  }

  private lookup(command: KittyCommand): KittyImage | undefined {
    if (command.imageId) return this.images.get(command.imageId);
    if (command.imageNumber) {
      let best: KittyImage | undefined;
      for (const image of this.images.values()) if (image.number === command.imageNumber && (!best || image.lastUsed > best.lastUsed)) best = image;
      return best;
    }
    return undefined;
  }

  private parentExists(command: KittyCommand): boolean {
    for (const placement of this.placements.values()) {
      if (placement.imageId === command.parentImageId && (!command.parentPlacementId || placement.placementId === command.parentPlacementId)) return true;
    }
    return false;
  }

  private display(command: KittyCommand, imageId: number, cursor: KittyCursorContext, outcome: KittyOutcome) {
    const image = this.images.get(imageId);
    if (!image) return;
    image.lastUsed = ++this.clock;
    if (this.placements.size >= KITTY_LIMITS.maxPlacements) {
      // The oldest placement makes room; a program cannot grow the table without bound.
      const oldest = this.placements.keys().next().value;
      if (oldest !== undefined) this.placements.delete(oldest);
    }
    // The same image and placement id replaces the earlier placement.
    if (command.placementId) {
      for (const [key, placement] of this.placements) if (placement.imageId === imageId && placement.placementId === command.placementId) this.placements.delete(key);
    }
    const srcW = command.srcW > 0 ? Math.min(command.srcW, image.width - Math.min(command.srcX, image.width)) : image.width - Math.min(command.srcX, image.width);
    const srcH = command.srcH > 0 ? Math.min(command.srcH, image.height - Math.min(command.srcY, image.height)) : image.height - Math.min(command.srcY, image.height);
    const widthPx = srcW + command.offsetX;
    const heightPx = srcH + command.offsetY;
    const cols = command.cols > 0 ? command.cols : Math.max(1, Math.ceil(widthPx / Math.max(1, cursor.cellWidth)));
    const rows = command.rows > 0 ? command.rows : Math.max(1, Math.ceil(heightPx / Math.max(1, cursor.cellHeight)));
    const placement: KittyPlacement = {
      key: this.nextKey++,
      imageId,
      placementId: command.placementId,
      row: cursor.row,
      col: cursor.col,
      srcX: Math.min(command.srcX, image.width),
      srcY: Math.min(command.srcY, image.height),
      srcW: Math.max(0, srcW),
      srcH: Math.max(0, srcH),
      offsetX: command.offsetX,
      offsetY: command.offsetY,
      cols: Math.min(cols, 1000),
      rows: Math.min(rows, 1000),
      zIndex: command.zIndex,
      ...(command.parentImageId ? { parent: { imageId: command.parentImageId, placementId: command.parentPlacementId, h: command.relH, v: command.relV } } : {}),
    };
    this.placements.set(placement.key, placement);
    outcome.changed = true;
    // A relative placement never moves the cursor.
    if (command.cursorPolicy === 0 && !placement.parent) outcome.advance = { cols: placement.cols, rows: placement.rows };
  }

  /** Cell position of a placement; a relative one is offset from its parent's cell (chains are followed, cycles stop). */
  resolvePosition(placement: KittyPlacement, depth = 0): { row: number; col: number } {
    if (!placement.parent || depth > 8) return { row: placement.row, col: placement.col };
    let parent: KittyPlacement | undefined;
    for (const candidate of this.placements.values()) {
      if (candidate.key !== placement.key && candidate.imageId === placement.parent.imageId && (!placement.parent.placementId || candidate.placementId === placement.parent.placementId)) parent = candidate;
    }
    if (!parent) return { row: placement.row, col: placement.col };
    const base = this.resolvePosition(parent, depth + 1);
    return { row: base.row + placement.parent.v, col: base.col + placement.parent.h };
  }

  // ----- deletion -------------------------------------------------------------------------------------------------

  private remove(command: KittyCommand, cursor: KittyCursorContext): boolean {
    const spec = command.deleteSpec || "a";
    const free = spec !== spec.toLowerCase();
    const kind = spec.toLowerCase();
    let matched: KittyPlacement[] = [];
    const all = [...this.placements.values()];
    const covers = (placement: KittyPlacement, row: number, col: number) => {
      const position = this.resolvePosition(placement);
      return row >= position.row && row < position.row + placement.rows && col >= position.col && col < position.col + placement.cols;
    };
    switch (kind) {
      case "a":
        matched = all;
        break;
      case "i":
        matched = all.filter((p) => p.imageId === command.imageId && (!command.placementId || p.placementId === command.placementId));
        break;
      case "n": {
        const image = this.lookup(command);
        matched = image ? all.filter((p) => p.imageId === image.id && (!command.placementId || p.placementId === command.placementId)) : [];
        break;
      }
      case "c":
        matched = all.filter((p) => covers(p, cursor.row, cursor.col));
        break;
      case "p":
        matched = all.filter((p) => covers(p, command.srcY > 0 ? command.srcY : command.raw.y ? Number(command.raw.y) : 0, command.srcX));
        break;
      case "q":
        matched = all.filter((p) => p.zIndex === command.zIndex && covers(p, command.srcY, command.srcX));
        break;
      case "x":
        matched = all.filter((p) => {
          const position = this.resolvePosition(p);
          return command.srcX >= position.col && command.srcX < position.col + p.cols;
        });
        break;
      case "y":
        matched = all.filter((p) => {
          const position = this.resolvePosition(p);
          return command.srcY >= position.row && command.srcY < position.row + p.rows;
        });
        break;
      case "z":
        matched = all.filter((p) => p.zIndex === command.zIndex);
        break;
      case "f": {
        // Animation frames: keep the root frame, drop the rest.
        const image = this.lookup(command);
        if (image && image.frames.length > 1) {
          image.bytes = image.frames[0]!.rgba.byteLength;
          image.frames = [image.frames[0]!];
          image.currentFrame = 1;
          image.animationState = 1;
          return true;
        }
        return false;
      }
      default:
        return false;
    }
    for (const placement of matched) this.placements.delete(placement.key);
    if (free) {
      const imageIds = new Set(matched.map((p) => p.imageId));
      if (kind === "i" || kind === "n") {
        const image = this.lookup(command);
        if (image) imageIds.add(image.id);
      }
      for (const id of imageIds) if (![...this.placements.values()].some((p) => p.imageId === id)) this.images.delete(id);
    }
    return matched.length > 0 || free;
  }

  /** Drops placements whose anchor row left the scrollback (called with the first row still in the buffer). */
  pruneBefore(firstRow: number): boolean {
    let changed = false;
    for (const [key, placement] of this.placements) {
      if (placement.row + placement.rows <= firstRow && !placement.parent) {
        this.placements.delete(key);
        changed = true;
      }
    }
    return changed;
  }

  /** A terminal reset (`RIS`) or alternate-screen switch clears every placement. */
  clearPlacements(): boolean {
    const had = this.placements.size > 0;
    this.placements.clear();
    return had;
  }

  // ----- animation ------------------------------------------------------------------------------------------------

  private async frame(command: KittyCommand, outcome: KittyOutcome) {
    const image = this.lookup(command);
    if (!image) {
      this.finish(command, outcome, codeError("ENOENT", "No such image."));
      return;
    }
    const decoded = await this.decodePixels({ ...command, width: command.width, height: command.height }, command.payload);
    if ("error" in decoded) {
      this.finish(command, outcome, decoded.error);
      return;
    }
    const edit = Number(command.raw.r ?? 0);
    const base = Number(command.raw.c ?? 0);
    const mode = Number(command.raw.X ?? 0);
    const background = Number(command.raw.Y ?? 0) >>> 0;
    const gap = Number(command.raw.z ?? 0);
    const x = command.srcX;
    const y = command.srcY;
    if (decoded.image.width + x > image.width || decoded.image.height + y > image.height) {
      this.finish(command, outcome, codeError("EINVAL", "The frame does not fit inside the image."));
      return;
    }
    const target = edit > 0 ? image.frames[edit - 1] : undefined;
    if (edit > image.frames.length) {
      this.finish(command, outcome, codeError("ENOENT", "No such frame."));
      return;
    }
    if (edit === 0 && image.frames.length >= KITTY_LIMITS.maxFramesPerImage) {
      this.finish(command, outcome, codeError("ENOMEM", "The image has too many frames."));
      return;
    }
    let canvas: Uint8Array;
    if (target) canvas = target.rgba;
    else if (base > 0 && image.frames[base - 1]) canvas = new Uint8Array(image.frames[base - 1]!.rgba);
    else {
      canvas = new Uint8Array(image.width * image.height * 4);
      if (background) for (let i = 0; i < canvas.length; i += 4) { canvas[i] = (background >>> 24) & 255; canvas[i + 1] = (background >>> 16) & 255; canvas[i + 2] = (background >>> 8) & 255; canvas[i + 3] = background & 255; }
    }
    if (!target && image.bytes + canvas.byteLength > KITTY_LIMITS.maxTotalBytes) {
      this.finish(command, outcome, codeError("ENOMEM", "No room for another frame."));
      return;
    }
    blit(canvas, image.width, decoded.image.rgba, decoded.image.width, decoded.image.height, x, y, mode === 1);
    if (target) {
      if (gap !== 0) target.gap = Math.max(0, gap);
    } else {
      image.frames.push({ rgba: canvas, gap: Math.max(0, gap) });
      image.bytes += canvas.byteLength;
    }
    image.lastUsed = ++this.clock;
    outcome.changed = true;
    this.finish(command, outcome, "OK", image.id);
  }

  private animate(command: KittyCommand, outcome: KittyOutcome) {
    const image = this.lookup(command);
    if (!image) {
      this.finish(command, outcome, codeError("ENOENT", "No such image."));
      return;
    }
    const state = Number(command.raw.s ?? 0);
    if (state === 1 || state === 2 || state === 3) image.animationState = state;
    const current = Number(command.raw.c ?? 0);
    if (current >= 1 && current <= image.frames.length) image.currentFrame = current;
    const edit = Number(command.raw.r ?? 0);
    const gap = command.raw.z;
    if (edit >= 1 && edit <= image.frames.length && gap !== undefined) image.frames[edit - 1]!.gap = Math.max(0, Number(gap));
    const loops = Number(command.raw.v ?? 0);
    if (loops > 0) image.loops = loops === 1 ? 0 : loops - 1;
    outcome.changed = true;
    this.finish(command, outcome, "OK", image.id);
  }

  private compose(command: KittyCommand, outcome: KittyOutcome) {
    const image = this.lookup(command);
    const sourceNumber = Number(command.raw.r ?? 0);
    const destinationNumber = Number(command.raw.c ?? 0);
    const source = image?.frames[sourceNumber - 1];
    const destination = image?.frames[destinationNumber - 1];
    if (!image || !source || !destination) {
      this.finish(command, outcome, codeError("ENOENT", "No such image or frame."));
      return;
    }
    const w = command.srcW > 0 ? command.srcW : image.width - command.srcX;
    const h = command.srcH > 0 ? command.srcH : image.height - command.srcY;
    const dx = command.offsetX;
    const dy = command.offsetY;
    if (command.srcX + w > image.width || command.srcY + h > image.height || dx + w > image.width || dy + h > image.height || w < 1 || h < 1) {
      this.finish(command, outcome, codeError("EINVAL", "The rectangle does not fit inside the image."));
      return;
    }
    const piece = new Uint8Array(w * h * 4);
    for (let row = 0; row < h; row += 1) {
      const from = ((command.srcY + row) * image.width + command.srcX) * 4;
      piece.set(source.rgba.subarray(from, from + w * 4), row * w * 4);
    }
    blit(destination.rgba, image.width, piece, w, h, dx, dy, command.cursorPolicy === 1);
    outcome.changed = true;
    this.finish(command, outcome, "OK", image.id);
  }

  /** The frame an animated image shows now, and when to look again (ms), or null when it is still. */
  nextFrame(imageId: number): { frame: number; delayMs: number } | null {
    const image = this.images.get(imageId);
    if (!image || image.frames.length < 2 || image.animationState !== 3) return null;
    const next = image.currentFrame % image.frames.length;
    const gap = image.frames[image.currentFrame - 1]!.gap || 40;
    if (next === 0 && image.loops === 1) {
      image.animationState = 1;
      return null;
    }
    return { frame: next + 1, delayMs: Math.max(10, gap) };
  }

  advanceFrame(imageId: number, frame: number) {
    const image = this.images.get(imageId);
    if (!image) return;
    if (frame === 1 && image.loops > 1) image.loops -= 1;
    image.currentFrame = frame;
  }
}

/** Source-over (or overwrite) blit of an RGBA rectangle into an RGBA canvas. */
function blit(canvas: Uint8Array, canvasWidth: number, piece: Uint8Array, width: number, height: number, x: number, y: number, overwrite: boolean) {
  for (let row = 0; row < height; row += 1) {
    for (let col = 0; col < width; col += 1) {
      const from = (row * width + col) * 4;
      const to = ((y + row) * canvasWidth + x + col) * 4;
      if (overwrite) {
        canvas[to] = piece[from]!;
        canvas[to + 1] = piece[from + 1]!;
        canvas[to + 2] = piece[from + 2]!;
        canvas[to + 3] = piece[from + 3]!;
        continue;
      }
      const alpha = piece[from + 3]! / 255;
      const backAlpha = canvas[to + 3]! / 255;
      const outAlpha = alpha + backAlpha * (1 - alpha);
      if (outAlpha === 0) continue;
      for (let channel = 0; channel < 3; channel += 1) {
        canvas[to + channel] = Math.round((piece[from + channel]! * alpha + canvas[to + channel]! * backAlpha * (1 - alpha)) / outAlpha);
      }
      canvas[to + 3] = Math.round(outAlpha * 255);
    }
  }
}
