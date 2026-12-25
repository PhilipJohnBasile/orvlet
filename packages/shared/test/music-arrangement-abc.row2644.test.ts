// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import test from "node:test";
import { arrangementToYueAbc, arrangementToYueLyrics, type Arrangement } from "../src/music-arrangement/index.js";

function song(overrides: Partial<Arrangement> = {}): Arrangement {
  return {
    schemaVersion: 1,
    title: "t",
    bpm: 96,
    key: { tonic: "G", mode: "major" },
    timeSignature: { beats: 4, unit: 4 },
    sections: [{ id: "v", name: "Verse", bars: 2 }, { id: "c", name: "Chorus", bars: 1 }],
    tracks: [{ id: "m", name: "Lead", kind: "melody", program: 0, notes: [
      { startBeat: 0, durationBeats: 1, pitch: 67, velocity: 90 },
      { startBeat: 1, durationBeats: 1, pitch: 66, velocity: 90 },
      { startBeat: 2, durationBeats: 1, pitch: 65, velocity: 90 },
      { startBeat: 3, durationBeats: 2, pitch: 74, velocity: 90 },
      { startBeat: 6, durationBeats: 0.5, pitch: 60, velocity: 90 },
      { startBeat: 8, durationBeats: 4, pitch: 79, velocity: 90 },
    ] }],
    lyrics: [{ sectionId: "c", startBeat: 0, text: "sing it" }, { sectionId: "v", startBeat: 4, text: "line two" }, { sectionId: "v", startBeat: 0, text: "line one" }],
    references: [],
    ...overrides,
  };
}

test("row 2644: the score is a YuE2 melody ABC with key-aware accidentals, ties across bar lines and one block per section", () => {
  const abc = arrangementToYueAbc(song());
  assert.equal(abc, [
    "X:1", "T:", "M:4/4", "L:1/32", "Q:1/4=96",
    'V: Vocal clef=treble name="Vocal Melody" snm="Vocal"',
    'V: Ins clef=treble name="Ins Melody" snm="Inst."',
    "K:G",
    "% verse", "V: Vocal", "G8F8=F8d8-|d8z8C4z12|", "V: Ins", "Z2|",
    "% chorus", "V: Vocal", "g32|", "V: Ins", "Z|",
    "",
  ].join("\n"));
});

test("row 2644: flat keys spell black keys as flats, minor keys add m, empty bars are Z and an edited note changes the score", () => {
  const minor = song({ key: { tonic: "F", mode: "minor" }, tracks: [{ id: "m", name: "Lead", kind: "melody", program: 0, notes: [{ startBeat: 0, durationBeats: 1, pitch: 61, velocity: 90 }, { startBeat: 1, durationBeats: 1, pitch: 68, velocity: 90 }] }] });
  const abc = arrangementToYueAbc(minor);
  assert.match(abc, /K:Fm\n/u);
  // F minor has Db and Ab in its signature: no accidental needed.
  assert.match(abc, /V: Vocal\nD8A8z16\|Z\|\n/u);
  const edited = arrangementToYueAbc({ ...minor, tracks: [{ ...minor.tracks[0]!, notes: [{ startBeat: 0, durationBeats: 1, pitch: 62, velocity: 90 }] }] });
  assert.notEqual(edited, abc);
  assert.match(edited, /=D8z24/u);
});

test("row 2644: a vocal-notation track wins over the melody track", () => {
  const a = song({ tracks: [
    { id: "m", name: "Lead", kind: "melody", program: 0, notes: [{ startBeat: 0, durationBeats: 4, pitch: 60, velocity: 90 }] },
    { id: "v", name: "Voice", kind: "vocal-notation", program: 0, notes: [{ startBeat: 0, durationBeats: 4, pitch: 72, velocity: 90 }] },
  ] });
  assert.match(arrangementToYueAbc(a), /V: Vocal\nc32\|Z\|/u);
});

test("row 2644: lyrics are grouped per section in beat order under YuE2 section tags", () => {
  assert.equal(arrangementToYueLyrics(song()), "[Verse]\nline one\nline two\n\n[Chorus]\nsing it");
});
