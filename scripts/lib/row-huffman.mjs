// Row-Huffman codec for 4-bit symbols (row 2655, specs/row-huffman-experts.md).
// Ported in design from an earlier engine project's `codec_row_huff.h` (MIT, Copyright (c) 2026 Philip John Basile; NOTICE.md).
const NSYM = 16;
const MAGIC = 0x31464852; // "RHF1" little-endian

export function nibbleHistogram(bytes) {
  const counts = new Float64Array(NSYM);
  const pair = new Uint32Array(256);
  for (let index = 0; index < bytes.length; index += 1) pair[bytes[index]] += 1;
  for (let value = 0; value < 256; value += 1) { counts[value & 15] += pair[value]; counts[value >> 4] += pair[value]; }
  return counts;
}

export function buildLengths(counts) {
  const lengths = new Uint8Array(NSYM);
  const nodes = [];
  for (let symbol = 0; symbol < NSYM; symbol += 1) if (counts[symbol] > 0) nodes.push({ weight: counts[symbol], symbol, alive: true });
  if (nodes.length === 0) return lengths;
  if (nodes.length === 1) { lengths[nodes[0].symbol] = 1; return lengths; }
  let remaining = nodes.length;
  let root = nodes[0];
  while (remaining > 1) {
    let a = -1; let b = -1;
    for (let index = 0; index < nodes.length; index += 1) {
      if (!nodes[index].alive) continue;
      if (a < 0 || nodes[index].weight < nodes[a].weight) { b = a; a = index; } else if (b < 0 || nodes[index].weight < nodes[b].weight) b = index;
    }
    root = { weight: nodes[a].weight + nodes[b].weight, symbol: -1, left: nodes[a], right: nodes[b], alive: true };
    nodes[a].alive = false; nodes[b].alive = false; nodes.push(root); remaining -= 1;
  }
  const stack = [[root, 0]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop();
    if (node.symbol >= 0) { lengths[node.symbol] = depth; continue; }
    stack.push([node.left, depth + 1], [node.right, depth + 1]);
  }
  return lengths;
}

function reverseBits(value, width) {
  let out = 0;
  for (let bit = 0; bit < width; bit += 1) out |= ((value >> bit) & 1) << (width - 1 - bit);
  return out;
}

export function buildCodebook(lengths) {
  const order = [];
  for (let symbol = 0; symbol < NSYM; symbol += 1) if (lengths[symbol] > 0) order.push(symbol);
  order.sort((x, y) => lengths[x] - lengths[y] || x - y);
  const codeRev = new Uint32Array(NSYM);
  let code = 0; let previous = 0; let maxLen = 1;
  for (const symbol of order) {
    const length = lengths[symbol];
    code <<= length - previous; codeRev[symbol] = reverseBits(code, length); code += 1; previous = length;
    if (length > maxLen) maxLen = length;
  }
  const lutSize = 1 << maxLen;
  const lut = new Uint8Array(lutSize); // symbol in the low nibble, length in the high nibble (length <= 15)
  if (order.length === 1) lut.fill(order[0] | (1 << 4));
  else for (const symbol of order) {
    const length = lengths[symbol];
    for (let high = 0; high < 1 << (maxLen - length); high += 1) lut[codeRev[symbol] | (high << length)] = symbol | (length << 4);
  }
  return { lengths, codeRev, maxLen, lut };
}

function encodeRow(book, bytes, start, rowBytes, out, outStart) {
  let acc = 0; let bits = 0; let position = outStart;
  const { lengths, codeRev } = book;
  const put = (symbol) => {
    acc |= codeRev[symbol] << bits; bits += lengths[symbol];
    while (bits >= 8) { out[position++] = acc & 255; acc >>>= 8; bits -= 8; }
  };
  for (let index = 0; index < rowBytes; index += 1) { const value = bytes[start + index]; put(value & 15); put(value >> 4); }
  if (bits > 0) out[position++] = acc & 255;
  return position - outStart;
}

/** Encodes `rows` rows of `rowBytes` bytes; returns the container and the histogram-built lengths. */
export function encodeTensor(bytes, rowBytes, lengths = buildLengths(nibbleHistogram(bytes))) {
  if (rowBytes <= 0 || bytes.length % rowBytes !== 0) throw new RangeError("bytes must be a whole number of rows");
  const rows = bytes.length / rowBytes;
  const book = buildCodebook(lengths);
  const header = 4 + 4 + 4 + NSYM + 4 * (rows + 1);
  const scratch = new Uint8Array(rows * (rowBytes * 2 + 8));
  const offsets = new Uint32Array(rows + 1);
  let used = 0;
  for (let row = 0; row < rows; row += 1) { offsets[row] = used; used += encodeRow(book, bytes, row * rowBytes, rowBytes, scratch, used); }
  offsets[rows] = used;
  const out = new Uint8Array(header + used);
  const view = new DataView(out.buffer);
  view.setUint32(0, MAGIC, true); view.setUint32(4, rows, true); view.setUint32(8, rowBytes, true);
  out.set(lengths, 12);
  for (let row = 0; row <= rows; row += 1) view.setUint32(28 + 4 * row, offsets[row], true);
  out.set(scratch.subarray(0, used), header);
  return out;
}

export function openContainer(container) {
  const view = new DataView(container.buffer, container.byteOffset, container.byteLength);
  if (container.length < 28 || view.getUint32(0, true) !== MAGIC) throw new Error("not a row-Huffman container");
  const rows = view.getUint32(4, true); const rowBytes = view.getUint32(8, true);
  const lengths = container.subarray(12, 28);
  const payloadStart = 28 + 4 * (rows + 1);
  if (container.length < payloadStart || view.getUint32(28 + 4 * rows, true) !== container.length - payloadStart) throw new Error("corrupt row-Huffman container");
  return { rows, rowBytes, book: buildCodebook(Uint8Array.from(lengths)), view, payloadStart, container };
}

/** Decodes one row from its own offsets only. */
export function decodeRow(opened, row, out = new Uint8Array(opened.rowBytes)) {
  if (!(row >= 0 && row < opened.rows)) throw new RangeError("row out of range");
  const { book, container, view, payloadStart, rowBytes } = opened;
  const begin = payloadStart + view.getUint32(28 + 4 * row, true);
  const end = payloadStart + view.getUint32(28 + 4 * (row + 1), true);
  const { lut, maxLen } = book; const mask = (1 << maxLen) - 1;
  let acc = 0; let bits = 0; let position = begin;
  for (let index = 0; index < rowBytes; index += 1) {
    let value = 0;
    for (let half = 0; half < 2; half += 1) {
      while (bits <= 16 && position < end) { acc |= container[position++] << bits; bits += 8; }
      const entry = lut[acc & mask]; const length = entry >> 4;
      if (length === 0 || length > bits) throw new Error("corrupt row-Huffman stream");
      acc >>>= length; bits -= length; value |= (entry & 15) << (4 * half);
    }
    out[index] = value;
  }
  return out;
}

export function decodeAll(opened) {
  const out = new Uint8Array(opened.rows * opened.rowBytes);
  for (let row = 0; row < opened.rows; row += 1) decodeRow(opened, row, out.subarray(row * opened.rowBytes, (row + 1) * opened.rowBytes));
  return out;
}

export function entropyBitsPerNibble(counts) {
  let total = 0; for (const value of counts) total += value;
  let bits = 0; for (const value of counts) if (value > 0) bits -= (value / total) * Math.log2(value / total);
  return bits;
}
