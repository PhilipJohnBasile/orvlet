// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Renders a PTY byte stream with a headless xterm so a Python PTY fixture can read the screen the
// user would see. The TUI repaints only the cells that changed, so the raw byte stream does not
// contain its messages as contiguous text.
//
// argv: cols rows. stdin lines: `W <base64 bytes>` writes; `S` prints one JSON line with the
// rendered text (scrollback and viewport, one line per row, soft-wrapped rows joined) after every
// earlier write is parsed; `R <cols> <rows>` resizes the terminal (the fixture resizes the PTY too).
import { createInterface } from "node:readline";
import xterm from "@xterm/headless";

const [cols, rows] = process.argv.slice(2).map(Number);
const terminal = new xterm.Terminal({ cols, rows, scrollback: 5000, allowProposedApi: true });

const snapshot = () => {
  const buffer = terminal.buffer.active;
  const lines = [];
  for (let index = 0; index < buffer.length; index += 1) {
    const line = buffer.getLine(index);
    const text = line?.translateToString(true, 0, terminal.cols) ?? "";
    // A soft-wrapped row continues the previous one, so wrapped messages stay searchable.
    if (line?.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines.join("\n");
};

createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.startsWith("W ")) {
    terminal.write(Buffer.from(line.slice(2), "base64"));
  } else if (line.startsWith("R ")) {
    const [nextCols, nextRows] = line.slice(2).split(" ").map(Number);
    terminal.write("", () => terminal.resize(nextCols, nextRows));
  } else if (line === "S") {
    terminal.write("", () => process.stdout.write(`${JSON.stringify(snapshot())}\n`));
  }
});
