import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runTeachHighlight } from "../packages/desktop/src/main/computerUse/computerUseTeach.ts";
import type { ComputerUseCommand } from "../packages/shared/src/computerUse.ts";

test("teach walkthrough keeps a step visible by default and checkpoints before advancing", async () => {
  const shown: Array<{ rect: unknown; text: string; seconds: number }> = [];
  const client = {
    async request(method: string, params: Record<string, unknown>) {
      assert.equal(method, "resolveRegion");
      assert.deepEqual(params, { app: "pid:41", elementIndex: 8 });
      return { rect: { x: 4, y: 5, width: 60, height: 20 } };
    },
  };
  const overlay = { show: (item: (typeof shown)[number]) => shown.push(item), hide: () => {} };
  const command = {
    method: "highlight",
    app: "TextEdit",
    elementIndex: 8,
    text: "Select the text you want to make bold.",
  } satisfies Extract<ComputerUseCommand, { method: "highlight" }>;

  const result = await runTeachHighlight(client as never, command, "pid:41", overlay);
  assert.equal(result.ok, true);
  assert.deepEqual(shown, [{ rect: { x: 4, y: 5, width: 60, height: 20 }, text: command.text, seconds: 60 }]);

  const explicit = await runTeachHighlight(client as never, { ...command, seconds: 20 }, "pid:41", overlay);
  assert.equal(explicit.ok, true);
  assert.equal(shown[1]?.seconds, 20, "an explicit duration remains bounded and unchanged");

  const handler = readFileSync(new URL("../apps/orvlet-cli/packages/core/src/tool/handlers/computer-use-window-entries.ts", import.meta.url), "utf8");
  assert.match(handler, /Do not move to the next step until the current step is visibly confirmed/iu);
  assert.match(handler, /re-highlight the current step when needed/iu);
});
