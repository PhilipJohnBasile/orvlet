import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { binSpectrum, SPECTRUM_BARS } from "../src/lib/audioSpectrum.js";

describe("audio spectrum (row 2680)", () => {
  it("bins FFT magnitudes into 0-1 bars from the lower half", () => {
    const data = new Uint8Array(128).fill(0);
    data.fill(255, 0, 8);
    const bars = binSpectrum(data);
    assert.equal(bars.length, SPECTRUM_BARS);
    assert.equal(bars[0], 1);
    assert.equal(bars[SPECTRUM_BARS - 1], 0);
    assert.ok(Math.max(...bars) <= 1);
  });
});
