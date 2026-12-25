import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { isCount } from "./serving-profiles-and-dual-slot.js";

export const residencyRefreshVariable = "MLX_METAL_RESIDENCY_REFRESH_INTERVAL_MS";

export class IdleResidency {
  #observedAt: number;
  #refreshAt: number;
  #idle = false;
  readonly #interval: number;

  constructor(now: number, override?: string) {
    const interval = override === undefined ? 1000 : Number(override);
    if ((override !== undefined && !/^[0-9]+$/.test(override))
        || !isCount(interval) || !isCount(now)) {
      throw new Error("Invalid residency refresh configuration");
    }
    this.#interval = interval;
    this.#observedAt = this.#refreshAt = now;
  }

  observe(now: number, idle: boolean): boolean {
    if (!isCount(now, this.#observedAt)) throw new Error("Residency clock moved backwards");
    this.#observedAt = now;
    if (!idle || !this.#idle) this.#refreshAt = now;
    this.#idle = idle;
    if (!idle || this.#interval === 0 || now - this.#refreshAt < this.#interval) return false;
    this.#refreshAt = now;
    return true;
  }
}

export function admitPrefill(input: {
  route: "sparse" | "dense";
  sparseKernelReady: boolean;
  sparseBytes: number;
  denseBytes: number;
  availableBytes: number;
  pendingReclaimBytes: number;
  foreignDecodeReserveBytes: number;
}): number {
  const { route, sparseKernelReady, sparseBytes, denseBytes, availableBytes,
    pendingReclaimBytes, foreignDecodeReserveBytes } = input;
  if (![sparseBytes, denseBytes, availableBytes, pendingReclaimBytes, foreignDecodeReserveBytes]
    .every((value) => isCount(value))) throw new Error("Invalid prefill memory accounting");
  if (route !== "dense" && (route !== "sparse" || sparseKernelReady !== true)) {
    throw new Error("Requested prefill kernel is unavailable");
  }
  const required = route === "sparse" ? sparseBytes : denseBytes;
  if (required > availableBytes - pendingReclaimBytes - foreignDecodeReserveBytes) {
    throw new Error("Prefill exceeds available memory");
  }
  return required;
}

export function verifyWoADedup(weights: readonly { tensor: string; format: string; bytes: number }[]) {
  const matches = weights.filter(({ tensor }) => tensor === "wo_a");
  const [weight] = matches;
  if (matches.length !== 1 || weight?.format !== "MXFP8" || !isCount(weight.bytes, 1)) {
    throw new Error("wo_a requires a single MXFP8 allocation");
  }
  return weight.bytes;
}

export function resourcesToReclaim(resident: number, incoming: number): number {
  if (!isCount(resident) || !isCount(incoming) || incoming >= 499000) {
    throw new Error("Invalid or unadmittable resource count");
  }
  return Math.max(0, resident - (498999 - incoming));
}

export function toolFinishReason(toolsDeclared: boolean, result: "valid" | "none" | "invalid" | "truncated"):
  "tool_calls" | "stop" | "invalid_tool_call" {
  if (result === "none" || !toolsDeclared) return "stop";
  return result === "valid" ? "tool_calls" : "invalid_tool_call";
}

export function cacheDisposition(input: {
  keepCacheInRam: "inherit" | "on" | "off";
  defaultKeep: boolean;
  active: number;
  queued: number;
  checkpoints: number;
}): "retain" | "spill" {
  const { keepCacheInRam, defaultKeep } = input;
  if (!["inherit", "on", "off"].includes(keepCacheInRam)) throw new Error("Invalid cache policy");
  const referenced = hasReferences(input);
  return referenced || keepCacheInRam === "on" || (keepCacheInRam === "inherit" && defaultKeep)
    ? "retain" : "spill";
}

function hasReferences({ active, queued, checkpoints }: {
  active: number; queued: number; checkpoints: number;
}): boolean {
  const counts = [active, queued, checkpoints];
  if (!counts.every((count) => isCount(count))) throw new Error("Invalid cache reference count");
  return counts.some((count) => count > 0);
}

interface CacheMember {
  kind: "KVCache" | "BatchKVCache" | "RotatingKVCache";
  rank: number;
  length: number;
  absoluteOffset?: number;
}

export function cachedSequenceLength(members: readonly CacheMember[], previousLength = 0) {
  if (!isCount(previousLength)) throw new Error("Invalid prior sequence length");
  const lengths = new Set<number>();
  for (const { kind, length, absoluteOffset } of members) {
    if (!isCount(length) || (absoluteOffset !== undefined && !isCount(absoluteOffset, length))) {
      throw new Error("Invalid cache length or absolute offset");
    }
    if (kind === "RotatingKVCache") {
      if (absoluteOffset !== undefined) lengths.add(absoluteOffset);
    } else if (kind === "KVCache" || kind === "BatchKVCache") {
      if (absoluteOffset !== undefined && absoluteOffset !== length) {
        throw new Error("Full cache and absolute offset disagree");
      }
      lengths.add(length);
    } else {
      throw new Error("Unknown cache member");
    }
  }
  const [length] = lengths;
  if (length === undefined || lengths.size !== 1 || length < previousLength
      || members.some((member) => member.length > length)) {
    throw new Error("Missing, inconsistent or regressed global sequence length");
  }
  return length;
}

export function writeSavings(baselineBytes: number, writtenBytes: number) {
  if (!isCount(baselineBytes) || !isCount(writtenBytes) || writtenBytes > baselineBytes) {
    throw new Error("Invalid cache write accounting");
  }
  const avoidedBytes = baselineBytes - writtenBytes;
  return { writtenBytes, avoidedBytes, avoidedFraction: baselineBytes === 0 ? 0 : avoidedBytes / baselineBytes };
}

export function boundarySnapshot(input: {
  members: readonly CacheMember[];
  durableDeltas: boolean;
  snapshotBytes: number;
  deltaBytes: number;
}) {
  cachedSequenceLength(input.members);
  const skip = input.durableDeltas === true && input.members.every(({ kind, rank }) =>
    rank === 4 && (kind === "KVCache" || kind === "BatchKVCache"));
  if (!isCount(input.snapshotBytes) || !isCount(input.deltaBytes)) {
    throw new Error("Invalid snapshot or delta size");
  }
  const baselineBytes = input.snapshotBytes + input.deltaBytes;
  return { skip, ...writeSavings(baselineBytes, skip ? input.deltaBytes : baselineBytes) };
}

export function engramReadAhead(verifyRows: readonly (readonly number[])[], start: number, count: number) {
  if (!isCount(start) || !isCount(count, 1) || count > verifyRows.length - start) {
    throw new Error("Invalid Engram verify window");
  }
  const rows = new Set<number>();
  for (const position of verifyRows.slice(start, start + count)) {
    for (const row of position) {
      if (!isCount(row)) throw new Error("Invalid Engram row");
      rows.add(row);
    }
  }
  return [...rows].sort((a, b) => a - b);
}

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const digest = /^[0-9a-f]{64}$/;

interface Checkpoint {
  context: string;
  tokens: number;
  bytes: number;
  contentHash: string;
  parent: string | null;
}

function manifest(checkpoint: Checkpoint) {
  const { context, tokens, bytes, contentHash, parent } = checkpoint;
  if (typeof context !== "string" || !context.trim() || !isCount(tokens, 1) || !isCount(bytes, 1)
      || typeof contentHash !== "string" || !digest.test(contentHash)
      || (parent !== null && (typeof parent !== "string" || !digest.test(parent)))) {
    throw new Error("Invalid cache checkpoint manifest");
  }
  return JSON.stringify({ version: 1, context, tokens, bytes, contentHash, parent });
}

export function encodeCheckpoint(context: string, tokens: number, data: Uint8Array, parent: string | null) {
  const checkpoint = { context, tokens, bytes: data.byteLength, contentHash: sha256(data), parent };
  const body = manifest(checkpoint);
  const id = sha256(body);
  return { id, checkpoint, prepare: body + "\n", commit: `commit:${id}\n` };
}

export function recoverCheckpoints(wal: string, context: string, read: (hash: string) => Uint8Array | undefined) {
  let offset = 0;
  let latest: (Checkpoint & { id: string }) | undefined;
  while (offset < wal.length) {
    const manifestEnd = wal.indexOf("\n", offset);
    if (manifestEnd < 0) break;
    const commitEnd = wal.indexOf("\n", manifestEnd + 1);
    if (commitEnd < 0) break;
    const body = wal.slice(offset, manifestEnd);
    const id = sha256(body);
    if (wal.slice(manifestEnd + 1, commitEnd) !== `commit:${id}`) break;
    let checkpoint: Checkpoint;
    try {
      checkpoint = JSON.parse(body) as Checkpoint;
      if (manifest(checkpoint) !== body) break;
    } catch {
      break;
    }
    if (checkpoint.context !== context || checkpoint.parent !== (latest?.id ?? null)
        || checkpoint.tokens <= (latest?.tokens ?? 0)) break;
    const data = read(checkpoint.contentHash);
    if (!data || data.byteLength !== checkpoint.bytes || sha256(data) !== checkpoint.contentHash) break;
    latest = { ...checkpoint, id };
    offset = commitEnd + 1;
  }
  return { latest, safeBytes: Buffer.byteLength(wal.slice(0, offset)), damagedTail: offset !== wal.length };
}

export function releasableSwaBytes(input: {
  bytes: number; active: number; queued: number; checkpoints: number;
}) {
  if (!isCount(input.bytes)) throw new Error("Invalid SWA allocation");
  return hasReferences(input) ? 0 : input.bytes;
}

const pngMagic = Buffer.from("89504e470d0a1a0a", "hex");

function pngSize(bytes: Buffer): readonly [number, number] {
  if (bytes.length >= 45 && bytes.subarray(0, 8).equals(pngMagic) && bytes.readUInt32BE(8) === 13
      && bytes.toString("ascii", 12, 16) === "IHDR") {
    let offset = 33;
    let data = false;
    while (offset + 12 <= bytes.length) {
      const size = bytes.readUInt32BE(offset);
      const kind = bytes.toString("ascii", offset + 4, offset + 8);
      const end = offset + size + 12;
      if (end > bytes.length || kind === "IHDR") break;
      if (kind === "IDAT" && size > 0) data = true;
      if (kind === "IEND" && size === 0 && data && end === bytes.length) {
        return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
      }
      offset = end;
    }
  }
  throw new Error("Invalid PNG signature or structure");
}

function jpegSize(bytes: Buffer): readonly [number, number] {
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8
      || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) {
    throw new Error("Invalid JPEG signature");
  }
  let size: readonly [number, number] | undefined;
  for (let offset = 2; offset + 4 < bytes.length;) {
    if (bytes[offset++] !== 0xff) break;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (offset + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length - 2) break;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (size || length < 8) break;
      size = [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)];
    }
    if (marker === 0xda && size && length >= 6 && offset + length < bytes.length - 2) return size;
    offset += length;
  }
  throw new Error("Invalid JPEG frame or scan");
}

export function sanitizeVision(input: {
  mime: string; base64: string; maxBytes: number; maxDimension: number; maxPixels: number;
}) {
  const { mime, base64, maxBytes, maxDimension, maxPixels } = input;
  if (mime !== "image/png" && mime !== "image/jpeg") throw new Error("Unsupported vision MIME");
  if (![maxBytes, maxDimension, maxPixels].every((value) => isCount(value, 1))) {
    throw new Error("Invalid vision limits");
  }
  const encoded = base64.replace(/[\t\n\r ]/g, "");
  const unpadded = encoded.replace(/=+$/, "");
  const padding = encoded.length - unpadded.length;
  if (!/^[A-Za-z0-9+/_-]+$/.test(unpadded) || (/[+/]/.test(unpadded) && /[-_]/.test(unpadded))
      || unpadded.length % 4 === 1 || padding > 2 || (padding > 0 && encoded.length % 4 !== 0)) {
    throw new Error("Malformed vision base64");
  }
  if (Math.floor(unpadded.length * 3 / 4) > maxBytes) throw new Error("Vision payload exceeds decoded cap");
  const normalized = unpadded.replace(/-/g, "+").replace(/_/g, "/");
  const bytes = Buffer.from(normalized, "base64");
  if (bytes.toString("base64").replace(/=+$/, "") !== normalized) {
    throw new Error("Noncanonical vision base64");
  }
  const [width, height] = mime === "image/png" ? pngSize(bytes) : jpegSize(bytes);
  if (!isCount(width, 1) || !isCount(height, 1) || width > maxDimension || height > maxDimension
      || width > Math.floor(maxPixels / height)) throw new Error("Vision dimensions exceed limits");
  return { mime, width, height, bytes };
}
