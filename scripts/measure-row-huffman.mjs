#!/usr/bin/env node
// Row 2655 (specs/row-huffman-experts.md): lossless row-Huffman ratio, bit-exactness and CPU decode speed on
// routed-expert code tensors read straight from a pack's safetensors shards.
//   node scripts/measure-row-huffman.mjs <pack dir> [--tensors 6] [--rows 4096] [--full] [--json]
// Origin: an earlier engine project's `codec_row_huff.h` (MIT; NOTICE.md).
import { closeSync, openSync, readdirSync, readSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildLengths, decodeAll, encodeTensor, entropyBitsPerNibble, nibbleHistogram, openContainer } from "./lib/row-huffman.mjs";

const CODE_SUFFIX = /\.(tq2_packed|jt_packed|weight)$/u;

export function listCodeTensors(file) {
  const fd = openSync(file, "r");
  try {
    const head = Buffer.alloc(8); readSync(fd, head, 0, 8, 0);
    const size = Number(head.readBigUInt64LE(0)); const json = Buffer.alloc(size); readSync(fd, json, 0, size, 8);
    const header = JSON.parse(json.toString("utf8"));
    const base = 8 + size;
    return Object.entries(header).filter(([name, info]) => name !== "__metadata__" && /switch_mlp|experts/u.test(name) && CODE_SUFFIX.test(name)
      && (info.dtype === "U32" || info.dtype === "U8" || info.dtype === "I32") && info.shape.length === 3 && Object.hasOwn(header, name.replace(CODE_SUFFIX, "") + ".scales") === (name.endsWith(".weight")) )
      .map(([name, info]) => ({ file, name, shape: info.shape, bytesPerElement: info.dtype === "U8" ? 1 : 4, start: base + info.data_offsets[0], end: base + info.data_offsets[1] }));
  } finally { closeSync(fd); }
}

function readRange(file, start, length) {
  const fd = openSync(file, "r");
  try { const buffer = Buffer.alloc(length); let done = 0; while (done < length) { const n = readSync(fd, buffer, done, length - done, start + done); if (n <= 0) throw new Error("short read"); done += n; } return new Uint8Array(buffer.buffer, buffer.byteOffset, length); } finally { closeSync(fd); }
}

export function measureTensor(info, { rows: sampleRows, full }) {
  const rowBytes = info.shape[2] * info.bytesPerElement;
  const totalRows = info.shape[0] * info.shape[1];
  const take = full ? totalRows : Math.min(sampleRows, totalRows);
  // Whole experts' leading rows in several evenly spaced chunks so sampling covers the tensor, not just expert 0.
  const chunks = full ? 1 : 8; const per = Math.floor(take / chunks);
  const parts = [];
  for (let chunk = 0; chunk < chunks; chunk += 1) {
    const firstRow = full ? 0 : Math.floor((totalRows - per) * chunk / Math.max(1, chunks - 1));
    parts.push(readRange(info.file, info.start + firstRow * rowBytes, (full ? totalRows : per) * rowBytes));
  }
  const raw = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0; for (const part of parts) { raw.set(part, at); at += part.length; }
  const counts = nibbleHistogram(raw);
  const encodeStart = process.hrtime.bigint();
  const container = encodeTensor(raw, rowBytes, buildLengths(counts));
  const encodeSeconds = Number(process.hrtime.bigint() - encodeStart) / 1e9;
  const opened = openContainer(container);
  const decodeStart = process.hrtime.bigint();
  const decoded = decodeAll(opened);
  const decodeSeconds = Number(process.hrtime.bigint() - decodeStart) / 1e9;
  let exact = decoded.length === raw.length;
  for (let index = 0; exact && index < raw.length; index += 1) if (decoded[index] !== raw[index]) exact = false;
  return { name: info.name, rows: raw.length / rowBytes, rowBytes, rawBytes: raw.length, codedBytes: container.length, ratio: container.length / raw.length,
    entropyBound: entropyBitsPerNibble(counts) / 4, bitExact: exact, encodeMBps: raw.length / 1e6 / encodeSeconds, decodeMBps: raw.length / 1e6 / decodeSeconds };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = process.argv.slice(2); const dir = resolve(args.find((a) => !a.startsWith("--")) ?? ".");
  const flag = (name, fallback) => { const index = args.indexOf(name); return index < 0 ? fallback : Number(args[index + 1]); };
  const wanted = flag("--tensors", 6); const rows = flag("--rows", 4096); const full = args.includes("--full");
  const shards = readdirSync(dir).filter((n) => n.endsWith(".safetensors")).sort();
  const all = [];
  for (const shard of shards) { all.push(...listCodeTensors(join(dir, shard))); if (all.length >= wanted * 8) break; }
  const step = Math.max(1, Math.floor(all.length / wanted));
  const picked = all.filter((_, index) => index % step === 0).slice(0, wanted);
  const results = picked.map((info) => measureTensor(info, { rows, full }));
  const raw = results.reduce((s, r) => s + r.rawBytes, 0); const coded = results.reduce((s, r) => s + r.codedBytes, 0);
  const report = { pack: dir, tensorsCandidates: all.length, tensors: results, totalRatio: coded / raw, allBitExact: results.every((r) => r.bitExact) };
  if (args.includes("--json")) console.log(JSON.stringify(report, null, 1));
  else { for (const r of results) console.log(`${r.name} rows=${r.rows} ratio=${r.ratio.toFixed(4)} entropy=${r.entropyBound.toFixed(4)} exact=${r.bitExact} decode=${r.decodeMBps.toFixed(0)} MB/s`); console.log(`total ratio ${report.totalRatio.toFixed(4)}, all bit-exact: ${report.allBitExact}`); }
  process.exit(report.allBitExact ? 0 : 1);
}
