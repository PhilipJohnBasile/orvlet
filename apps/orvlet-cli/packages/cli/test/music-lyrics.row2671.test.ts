import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanLyrics, MusicCommandError } from "../src/music/music-command.js";

test("cleanLyrics turns model headings into YuE2 section tags", () => {
  const out = cleanLyrics("**Verse 1**  \nSunrise spills across the water,\n\n**Chorus**\nOh, harbor light [end of text]");
  assert.equal(out, "[Verse]\nSunrise spills across the water,\n[Chorus]\nOh, harbor light");
});

test("cleanLyrics refuses an answer without section tags", () => {
  assert.throws(() => cleanLyrics("Just some prose about a harbor."), MusicCommandError);
});
