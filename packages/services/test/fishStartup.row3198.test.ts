import assert from "node:assert/strict";
import test from "node:test";
import { fishStartupArgs } from "../src/terminal/terminalService.js";

test("row 3198: fish starts with the no-query-term feature, other shells are untouched", () => {
  assert.deepEqual(fishStartupArgs("/opt/homebrew/bin/fish", ["-l"]), ["-C", "set -g fish_features $fish_features no-query-term", "-l"]);
  assert.deepEqual(fishStartupArgs("C:\\tools\\fish.exe", []), ["-C", "set -g fish_features $fish_features no-query-term"]);
  assert.deepEqual(fishStartupArgs("/bin/zsh", ["-l"]), ["-l"]);
  assert.deepEqual(fishStartupArgs("/usr/bin/fisheye", []), []);
});
