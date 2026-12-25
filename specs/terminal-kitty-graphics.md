# Kitty graphics in the terminal pane (rows 2445, 2447)

The terminal pane (xterm.js) draws images that a program sends with the Kitty graphics protocol
(`ESC _ G <control> ; <base64> ESC \`).

## Ownership

- **UI** (`packages/ui/src/terminal/kitty/`): `KittyStreamSplitter` cuts graphics sequences out of the output stream
  before xterm sees them (other APC strings pass through); `KittyGraphicsStore` holds images, animation frames and
  placements and enforces every limit; `KittyGraphicsOverlay` draws placements on canvases above the screen, anchored
  to buffer lines with xterm markers so they scroll with the text, and writes replies to the program's input.
  Commands run in stream order: xterm write callbacks fix the cursor after the text before each command.
- **Local Host** (`ITerminalService.readGraphicsFile`, `kittyGraphicsFile.ts`): the only code that reads files for
  graphics. Remote Files shells refuse file transmissions.

## Supported

Actions `t T p d f a c q`; formats RGB (24), RGBA (32), PNG (100); zlib (`o=z`); chunks (`m`); media `d` direct,
`f` file, `t` temporary file; source rectangle, offsets, cell size, z-index, cursor policy `C`; replies and `q=1/2`;
delete `a i n c p q x y z f` (capital also frees image data). Animation: frames (`a=f` with base frame, offset and
composition mode), gaps, control (`a=a` stop / run / loops / current frame), composition (`a=c`). Relative placement
(`P Q H V`) offsets a child from its parent's cell, follows chains, stops cycles and never moves the cursor.
Not supported: shared memory (`t=s`, answered `ENOTSUP`) and Unicode placeholders.

## Hardening (row 2445)

- File media (`t=f`, `t=t`) read only regular files inside the temporary directory (real path, symbolic links
  resolved, `O_NOFOLLOW`); `t=t` also needs `tty-graphics-protocol` in the name and deletes only such a file after
  reading. Anything else answers `EPERM`; nothing outside is read or deleted.
- Refused before allocation: an edge over 10,000 px, over 16 Mpx, mismatched payload size, a zlib stream that inflates
  past the declared size, more than 96 MiB of chunks, an APC sequence over 8 MiB (dropped, stream recovers).
- Quotas: 320 MiB of decoded pixels with least-recently-used eviction, 4,096 images, 4,096 placements, 256 frames per
  image. Every failure becomes an error reply (silenced by `q=2`); the pane never throws or blocks.

## Verification

Executed: `packages/ui/test/kittyGraphics.row2445-2447.test.ts` (12 tests: conformance and malicious fixtures, fuzz),
`packages/services/test/kittyGraphicsFile.row2445.test.ts` (3), and the real Electron run
`tests/fixtures/terminal-kitty-real-app.row2445-2447.mjs`.
