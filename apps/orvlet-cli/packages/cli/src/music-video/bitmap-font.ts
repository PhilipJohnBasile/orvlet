// 5x7 ASCII bitmap font (columns, bit 0 = top row) so frames carry text without a font file or a
// freetype build of ffmpeg. Glyphs for 0x20..0x7e.
const GLYPHS =
  "0000000000 00005f0000 0007000700 147f147f14 242a7f2a12 2313086462 3649552250 0005030000 001c224100 0041221c00 14083e0814 08083e0808 0050300000 0808080808 0060600000 2010080402 3e5149453e 00427f4000 4261514946 2141454b31 1814127f10 2745454539 3c4a494930 0171090503 3649494936 0649492 91e 0036360000 0056360000 0814224100 1414141414 0041221408 0201510906 3249794 13e 7e1111117e 7f49494936 3e41414122 7f41412 21c 7f49494941 7f09090901 3e4149497a 7f0808087f 00417f4100 2040413f01 7f08142241 7f40404040 7f020c027f 7f0408107f 3e4141413e 7f09090906 3e4151215e 7f09192946 4649494931 0101 7f0101 3f4040403f 1f2040201f 3f4038403f 6314081463 0708700807 6151494543 007f414100 0204081020 00417f0000 0402010204 4040404040 0001020400 2054545478 7f48444438 3844444420 38444448 7f 3854545418 087e090102 0c5252523e 7f08040478 00447d4000 2040443d00 7f10284400 00417f4000 7c04180478 7c08040478 3844444438 7c14141408 08141418 7c 7c08040408 4854545420 043f444020 3c4040207c 1c2040201c 3c4030403c 4428102844 0c5050503c 4464544c44 0008364100 00007f0000 0041360800 0808 2a1c08".replace(/\s+/g, "");

function columnsFor(code: number): number[] {
  const index = code - 0x20;
  const hex = GLYPHS.slice(index * 10, index * 10 + 10);
  if (index < 0 || hex.length < 10) return [0x02, 0x01, 0x51, 0x09, 0x06];
  return [0, 1, 2, 3, 4].map((i) => Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16));
}

export const GLYPH_WIDTH = 6;
export const GLYPH_HEIGHT = 7;

/** Calls `plot(x, y)` for every lit pixel of `text` at integer `scale`, starting at (x0, y0). */
export function drawBitmapText(text: string, x0: number, y0: number, scale: number, plot: (x: number, y: number) => void): void {
  let cursor = x0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 63;
    const columns = columnsFor(code >= 0x20 && code <= 0x7e ? code : 63);
    columns.forEach((bits, column) => {
      for (let row = 0; row < GLYPH_HEIGHT; row += 1) {
        if ((bits >> row) & 1) {
          for (let dy = 0; dy < scale; dy += 1) for (let dx = 0; dx < scale; dx += 1) plot(cursor + column * scale + dx, y0 + row * scale + dy);
        }
      }
    });
    cursor += GLYPH_WIDTH * scale;
  }
}
