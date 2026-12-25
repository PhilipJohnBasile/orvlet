// specs/predictive-local-echo.md (row 2390): local echo and server-echo reconciliation.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createPredictiveEcho,
  isRemoteTerminalCommand,
  isRemoteTerminalProgram,
} from "../src/terminal/predictiveEcho.js";

function harness(active = true) {
  let drawn = "";
  let cursor = 0;
  const echo = createPredictiveEcho({
    write: (text) => {
      drawn += text;
      for (const char of text) {
        if (char === "\b") cursor = Math.max(0, cursor - 1);
        else if (char !== "\n" && char !== "\r") cursor += 1;
      }
    },
    cursorX: () => cursor,
    isActive: () => active,
  });
  return { echo, drawn: () => drawn, reset: () => (drawn = "") };
}

test("typed characters appear at once and the server echo is not drawn twice", () => {
  const h = harness();
  h.echo.input("h");
  h.echo.input("i");
  assert.equal(h.drawn(), "hi", "both characters are visible before the server answers");
  assert.equal(h.echo.output("h"), "", "the first echo is consumed");
  assert.equal(h.echo.output("i"), "");
  assert.equal(h.echo.output("\r\n"), "\r\n", "the server's newline is drawn normally");
  assert.equal(h.drawn(), "hi", "no duplicate characters");
});

test("a mismatch erases the unconfirmed characters and then draws the real output", () => {
  const h = harness();
  h.echo.input("helo");
  assert.equal(h.drawn(), "helo");
  h.reset();
  assert.equal(h.echo.output("hello world"), "lo world", "only the matching prefix is consumed");
  assert.equal(h.drawn(), "\b \b", "the one wrong predicted character is erased; the caller draws the rest");
});

test("Enter keeps the prediction; control keys and an inactive link do not predict", () => {
  const h = harness();
  h.echo.input("make");
  assert.equal(h.echo.pending, "make");
  h.echo.input("\r");
  assert.equal(h.echo.pending, "make", "Enter does not throw away the pending echo");
  h.echo.input("\u007f");
  assert.equal(h.echo.pending, "", "Backspace clears it");
  h.echo.input("x");
  assert.equal(h.echo.pending, "x", "a new character predicts again");
  const inactive = harness(false);
  inactive.echo.input("ssh");
  assert.equal(inactive.echo.pending, "");
  assert.equal(inactive.drawn(), "");
});

test("ssh and mosh are the only terminals that get predictions", () => {
  assert.equal(isRemoteTerminalProgram("/usr/bin/ssh"), true);
  assert.equal(isRemoteTerminalProgram("mosh-client"), true);
  assert.equal(isRemoteTerminalProgram("zsh"), false);
  assert.equal(isRemoteTerminalProgram(null), false);
  assert.equal(isRemoteTerminalCommand("ssh user@host"), true);
  assert.equal(isRemoteTerminalCommand("sudo -u me /usr/bin/ssh host"), true);
  assert.equal(isRemoteTerminalCommand("git status"), false);
});
