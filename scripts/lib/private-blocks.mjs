// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Markers for text that stays in the private repository (specs/public-export-pipeline.md, "Private
// markers"). Any comment syntax works because only the marker word is matched:
//   orvlet-private:file    in the first five lines: the whole file is private
//   orvlet-private:begin / orvlet-private:end    on their own lines: the lines between them are private
//   orvlet-private:line    at the end of a line: that line is private

const FILE_MARKER = /\borvlet-private:file\b/u;
const BEGIN = /\borvlet-private:begin\b/u;
const END = /\borvlet-private:end\b/u;
const LINE = /\borvlet-private:line\b/u;

export function isPrivateFile(text) {
  return FILE_MARKER.test(text.split("\n", 5).join("\n"));
}

/** The text without its private lines. Throws on an unbalanced marker, so a typo can never publish a block. */
export function stripPrivateBlocks(text, path = "text") {
  if (!text.includes("orvlet-private:")) return text;
  const kept = [];
  let openedAt = 0;
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (BEGIN.test(line)) {
      if (openedAt) throw new Error(`${path}:${index + 1}: private block opened twice (first at line ${openedAt})`);
      openedAt = index + 1;
    } else if (END.test(line)) {
      if (!openedAt) throw new Error(`${path}:${index + 1}: private block closed but never opened`);
      openedAt = 0;
    } else if (!openedAt && !LINE.test(line)) kept.push(line);
  }
  if (openedAt) throw new Error(`${path}:${openedAt}: private block never closed`);
  return kept.join("\n");
}
