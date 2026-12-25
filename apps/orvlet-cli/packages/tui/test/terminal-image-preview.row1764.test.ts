// specs/tui.md, "Inline image previews": exact escape sequences, fallbacks and bounds.
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { test } from "node:test";
import { imageBlocks, imagePlaceholder, imagePreview } from "../src/app-image-preview.ts";
import { rawScrollbackBlock } from "../src/app-raw-transcript.tsx";
import { attachImagesToToolMessage, imagesFromToolResultDisplay, imagesFromToolResultPayload } from "../src/app-tool-images.ts";
import { detectTerminalGraphics, parseGraphicsReply, queryTerminalGraphics } from "../src/terminal-graphics.ts";

function png(width: number, height: number, rgba: number[], colorType = 6): Buffer {
  const channels = colorType === 6 ? 4 : 3;
  const rows: number[] = [];
  for (let y = 0; y < height; y++) {
    rows.push(0);
    for (let x = 0; x < width; x++) for (let c = 0; c < channels; c++) rows.push(rgba[(y * width + x) * 4 + c]!);
  }
  const chunk = (type: string, body: Buffer) => {
    const head = Buffer.alloc(8); head.writeUInt32BE(body.length, 0); head.write(type, 4, "latin1");
    return Buffer.concat([head, body, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = colorType;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.from(rows))), chunk("IEND", Buffer.alloc(0))]);
}
const url = (b: Buffer) => `data:image/png;base64,${b.toString("base64")}`;
// red, green / blue, white
const FIXTURE = url(png(2, 2, [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]));
const tty = { isTTY: true };

test("Kitty preview is the exact chunked raw RGB sequence", () => {
  const rgb = Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]).toString("base64");
  assert.equal(imagePreview(FIXTURE, "kitty"), `\u001b_Ga=T,q=2,f=24,s=2,v=2,c=1,r=1,C=1,m=0;${rgb}\u001b\\\n`);
});

test("Sixel preview is the exact palette and run sequence", () => {
  // Palette 3 blue, 12 green, 48 red, 63 white; band columns: red/blue, green/white.
  assert.equal(imagePreview(FIXTURE, "sixel"),
    "\n\u001b[1A\u001bP0;1;0q\"1;1;2;2#3;2;0;0;100#12;2;0;100;0#48;2;100;0;0#63;2;100;100;100"
    + "#3A?$#12?@$#48@?$#63?A\u001b\\\u001b[1B");
});

test("large images are downscaled to the cell bounds and chunked", () => {
  const big = Array.from({ length: 800 * 800 * 4 }, (_, i) => (i % 4 === 3 ? 255 : (i >> 3) & 255));
  const out = imagePreview(url(png(800, 800, big)), "kitty")!;
  assert.match(out, /^\u001b_Ga=T,q=2,f=24,s=192,v=192,c=24,r=12,C=1,m=1;/u);
  assert.ok(out.length < 256 * 1024);
  assert.equal(out.endsWith("\n".repeat(12)), true);
  assert.ok((out.match(/\u001b_Gm=/gu) ?? []).length > 1);
});

test("unsupported terminals, non-TTY, tmux and bad images keep the placeholder only", () => {
  assert.equal(imagePreview(FIXTURE, "none"), undefined);
  assert.equal(imagePreview("data:image/jpeg;base64,AAAA", "kitty"), undefined);
  assert.equal(imagePreview("data:image/png;base64,AAAA", "sixel"), undefined);
  assert.equal(imageBlocks([{ label: "a.png", dataUrl: FIXTURE }], "none"), "[image: a.png]\n");
  assert.equal(imagePlaceholder("a\u001b[2Jb"), "[image: a [2Jb]");
  assert.equal(detectTerminalGraphics({ env: { TERM: "xterm-kitty" }, isTTY: false }), "none");
  assert.equal(detectTerminalGraphics({ env: { TERM: "xterm-kitty", TMUX: "x" }, ...tty }), "none");
  assert.equal(detectTerminalGraphics({ env: { TERM: "xterm-256color" }, ...tty }), "none");
  assert.equal(detectTerminalGraphics({ env: { TERM: "dumb", TERM_PROGRAM: "ghostty" }, ...tty }), "none");
});

test("detection by environment and by query", async () => {
  assert.equal(detectTerminalGraphics({ env: { TERM: "xterm-kitty" }, ...tty }), "kitty");
  assert.equal(detectTerminalGraphics({ env: { TERM: "xterm-256color", TERM_PROGRAM: "ghostty" }, ...tty }), "kitty");
  assert.equal(detectTerminalGraphics({ env: { TERM: "xterm-256color", TERM_PROGRAM: "iTerm.app" }, ...tty }), "sixel");
  assert.equal(parseGraphicsReply("\u001b_Gi=31;OK\u001b\\\u001b[?62;c"), "kitty");
  assert.equal(parseGraphicsReply("\u001b[?62;4;22c"), "sixel");
  assert.equal(parseGraphicsReply("\u001b[?62;22c"), "none");
  const silent = { stdin: { on() {}, off() {} }, stdout: { write() {} } };
  assert.equal(await queryTerminalGraphics(silent, 5), "none");
  let listener: ((c: string) => void) | undefined;
  const wrote: string[] = [];
  const answering = {
    stdin: { on: (_e: "data", l: (c: string) => void) => { listener = l; }, off() {} },
    stdout: { write: (t: string) => { wrote.push(t); setTimeout(() => listener?.("\u001b[?62;4c"), 1); } },
  };
  assert.equal(await queryTerminalGraphics(answering, 500), "sixel");
  assert.equal(wrote[0], "\u001b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\u001b\\\u001b[c");
});

test("tool result displays populate Message.images (screenshots and Computer Use media)", () => {
  const b64 = FIXTURE.slice("data:image/png;base64,".length);
  assert.deepEqual(
    imagesFromToolResultDisplay({ kind: "node_repl_images", images: [{ base64: b64, mimeType: "image/png" }] }),
    [{ dataUrl: FIXTURE, label: "screenshot 1" }],
  );
  assert.deepEqual(
    imagesFromToolResultPayload({ result: { display: { kind: "cua", media: [{ data: b64, mimeType: "image/png" }, { mimeType: "image/png" }] } } }),
    [{ dataUrl: FIXTURE, label: "screenshot 1" }],
  );
  // Other displays, non-image media and oversize payloads yield nothing.
  assert.deepEqual(imagesFromToolResultDisplay({ kind: "file_diff" }), []);
  assert.deepEqual(imagesFromToolResultDisplay({ kind: "cua", media: [{ data: b64, mimeType: "text/plain" }] }), []);
  assert.deepEqual(imagesFromToolResultDisplay({ kind: "node_repl_images", images: [{ base64: "A".repeat(400_001), mimeType: "image/png" }] }), []);
  assert.deepEqual(imagesFromToolResultDisplay(undefined), []);

  const messages = [{
    content: "",
    role: "agent" as const,
    parts: [{ type: "tool" as const, toolCallId: "t1", toolName: "Browser", status: "completed" as const, detailLines: [] }],
  }];
  const attached = attachImagesToToolMessage(messages, "t1", [{ dataUrl: FIXTURE, label: "screenshot 1" }]);
  assert.deepEqual(attached[0]!.images, [{ dataUrl: FIXTURE, label: "screenshot 1" }]);
  // A repeated result does not duplicate the image; another tool's message is untouched.
  assert.deepEqual(attachImagesToToolMessage(attached, "t1", [{ dataUrl: FIXTURE, label: "screenshot 1" }])[0]!.images!.length, 1);
  assert.equal(attachImagesToToolMessage(messages, "other", [{ dataUrl: FIXTURE, label: "x" }])[0]!.images, undefined);
});

test("a queried graphics answer wins over the environment guess", () => {
  assert.equal(detectTerminalGraphics({ env: { TERM: "xterm-256color" }, ...tty, queried: "sixel" }), "sixel");
  assert.equal(detectTerminalGraphics({ env: { TERM: "xterm-256color" }, ...tty, queried: "none" }), "none");
  assert.equal(detectTerminalGraphics({ env: { TERM: "xterm-kitty", TMUX: "x" }, ...tty, queried: "kitty" }), "none");
});

test("raw scrollback prints the placeholder always and the preview only with graphics", () => {
  const message = { role: "agent" as const, content: "see", images: [{ label: "a.png", dataUrl: FIXTURE }] };
  assert.equal(rawScrollbackBlock(message), "Orvlet\nsee\n[image: a.png]\n\n");
  const withPreview = rawScrollbackBlock(message, "kitty")!;
  assert.ok(withPreview.startsWith("Orvlet\nsee\n[image: a.png]\n\u001b_Ga=T"));
  assert.equal(rawScrollbackBlock({ role: "agent", content: "plain" }), "Orvlet\nplain\n\n");
});
