// Fixed CC0 synthetic corpus for scripts/verify-research-coding-real-model.mjs (row 1522): short
// community notes and flat-shape PNGs with held-out labels authored by hand in this file. The
// labels are never sent to the model; the CLI compares them with the coded values.
import { deflateSync } from "node:zlib";

// ---------- fixed CC0 synthetic corpus with held-out labels (authored by hand, never sent) ----------
export const LICENSE = { name: "CC0 1.0 (synthetic corpus made for this verification)", source: "scripts/verify-research-coding-real-model.mjs" };
export const TEXT_ITEMS = [
  { id: "t01", text: "The bakery on the corner finally reopened and the bread is as good as I remembered. Lovely morning." },
  { id: "t02", text: "Waited forty minutes for the bus in the rain and then it drove past without stopping. Miserable." },
  { id: "t03", text: "The new library hours are a real help; I can study after work now. Grateful for the change." },
  { id: "t04", text: "My order arrived broken for the second time and support never answered. I'm done with them." },
  { id: "t05", text: "The park cleanup went well and the pond looks clear again. Thanks to everyone who came." },
  { id: "t06", text: "Our heating has been out for three days and the landlord is not picking up. Freezing and angry." },
];
export const TEXT_LABELS = [
  ["t01", "sentiment", "positive"], ["t01", "topic", "food"],
  ["t02", "sentiment", "negative"], ["t02", "topic", "transport"],
  ["t03", "sentiment", "positive"], ["t03", "topic", "other"],
  ["t04", "sentiment", "negative"], ["t04", "topic", "shopping"],
  ["t05", "sentiment", "positive"], ["t05", "topic", "other"],
  ["t06", "sentiment", "negative"], ["t06", "topic", "housing"],
];
export const TEXT_RUBRIC = {
  instructions: "You are coding short community notes for a qualitative study. Read the note and assign exactly one value per code. Quote the words that support each value as evidence.",
  codes: [
    { id: "sentiment", label: "Sentiment", description: "Whether the writer's overall feeling is positive or negative.", values: ["positive", "negative"] },
    { id: "topic", label: "Topic", description: "The main subject of the note.", values: ["food", "transport", "shopping", "housing", "other"] },
  ],
};

export function png(width, height, draw) {
  const pixels = Buffer.alloc(width * height * 3, 255);
  const paint = (x, y, [r, g, b]) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const offset = (y * width + x) * 3;
    pixels[offset] = r;
    pixels[offset + 1] = g;
    pixels[offset + 2] = b;
  };
  draw({
    circle: (cx, cy, radius, color) => {
      for (let y = cy - radius; y <= cy + radius; y += 1) for (let x = cx - radius; x <= cx + radius; x += 1) if ((x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2) paint(x, y, color);
    },
    square: (x0, y0, size, color) => {
      for (let y = y0; y < y0 + size; y += 1) for (let x = x0; x < x0 + size; x += 1) paint(x, y, color);
    },
  });
  const rows = [];
  for (let y = 0; y < height; y += 1) rows.push(Buffer.from([0]), pixels.subarray(y * width * 3, (y + 1) * width * 3));
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crcTable = [];
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable.push(c >>> 0);
    }
    let crc = 0xffffffff;
    for (const byte of body) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    const crcBuffer = Buffer.alloc(4);
    crcBuffer.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
    return Buffer.concat([length, body, crcBuffer]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}
const RED = [220, 30, 30];
const BLUE = [30, 60, 220];
const GREEN = [30, 160, 60];
export const IMAGES = {
  "red-circle.png": { draw: ({ circle }) => circle(160, 100, 60, RED), observation: "A single large red circle centred on a white background.", labels: { shape: "circle", colour: "red" } },
  "blue-square.png": { draw: ({ square }) => square(100, 40, 120, BLUE), observation: "One blue square on a white background.", labels: { shape: "square", colour: "blue" } },
  "green-circle.png": { draw: ({ circle }) => circle(160, 100, 60, GREEN), observation: "One green circle on a white background.", labels: { shape: "circle", colour: "green" } },
  "two-red-squares.png": { draw: ({ square }) => { square(30, 60, 80, RED); square(210, 60, 80, RED); }, observation: "Two red squares side by side on a white background.", labels: { shape: "square", colour: "red" } },
};
export const IMAGE_RUBRIC = {
  instructions: "You are coding simple synthetic images for a perception study. Each image shows one or more flat shapes of one colour on a white background. Assign exactly one value per code and describe what you see as evidence.",
  codes: [
    { id: "shape", label: "Shape", description: "The kind of shape drawn in the image.", values: ["circle", "square"] },
    { id: "colour", label: "Colour", description: "The colour of the shapes.", values: ["red", "blue", "green"] },
  ],
};
