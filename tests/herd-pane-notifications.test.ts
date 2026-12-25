// Herd's incremental OSC status parser (specs/herd.md, "Status").
import assert from "node:assert/strict";
import test from "node:test";
import { PaneNotificationParser } from "../packages/services/src/herd/domain/paneNotifications.ts";

const ESC = "\u001b";
const BEL = "\u0007";

test("only exact Orvlet status messages in admitted notification protocols produce status", () => {
  const parser = new PaneNotificationParser();
  assert.deepEqual(parser.push(`${ESC}]9;Orvlet: approval needed.${BEL}`), ["blocked"]);
  assert.deepEqual(parser.push(`${ESC}]99;i=approval:p=body;Orvlet: approval needed.${BEL}`), [
    "blocked",
  ]);
  assert.deepEqual(parser.push(`${ESC}]777;notify;Orvlet;Orvlet: approval needed.${BEL}`), [
    "blocked",
  ]);
  assert.deepEqual(parser.push(`${ESC}]9;Orvlet: the turn finished.${ESC}\\`), ["done"]);
  assert.deepEqual(parser.push(`${ESC}]99;p=title;Orvlet: the turn finished.${ESC}\\`), ["done"]);
  assert.deepEqual(parser.push(`${ESC}]777;notify;Orvlet;Orvlet: the turn finished.${ESC}\\`), [
    "done",
  ]);
});

test("progress, control messages, other actions and generic notification text do not set status", () => {
  const parser = new PaneNotificationParser();
  const input = [
    `${ESC}]9;4;1;50${BEL}`,
    `${ESC}]9;4${BEL}`,
    `${ESC}]99;i=run-1:p=close;${BEL}`,
    `${ESC}]99;i=run-1:p=alive;${BEL}`,
    `${ESC}]99;i=run-1:p=?;${BEL}`,
    `${ESC}]99;i=run-1:p=buttons;Orvlet: approval needed.${BEL}`,
    `${ESC}]777;set-title;Orvlet;Orvlet: approval needed.${BEL}`,
    `${ESC}]9;approval needed${BEL}`,
    `${ESC}]9;Orvlet: maybe approval needed?${BEL}`,
  ].join("");
  assert.deepEqual(parser.push(input), []);
});

test("sequence starts, payloads and ST terminators may cross PTY chunk boundaries", () => {
  const parser = new PaneNotificationParser();
  assert.deepEqual(parser.push(ESC), []);
  assert.deepEqual(parser.push("]9;Orvlet: approval"), []);
  assert.deepEqual(parser.push(` needed.${ESC}`), []);
  assert.deepEqual(parser.push("\\"), ["blocked"]);

  assert.deepEqual(
    parser.push(`${ESC}]777;notify;Orvlet;Orvlet: the turn finished.${BEL}${ESC}]9;`),
    ["done"],
  );
  assert.deepEqual(parser.push("Orvlet: approval needed.\u0007"), ["blocked"]);
});

test("oversized and malformed OSC strings are discarded without retaining their text", () => {
  const parser = new PaneNotificationParser();
  const oversized = `${ESC}]9;${"x".repeat(5_000)}${ESC}\\`;
  assert.deepEqual(parser.push(oversized), []);
  assert.deepEqual(parser.push(`${ESC}]9;Orvlet: approval needed.${BEL}`), ["blocked"]);

  parser.push(`${ESC}]9;partial`);
  parser.dispose();
  assert.deepEqual(parser.push(" payload\u0007"), []);
});
