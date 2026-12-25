// specs/persistent-terminals.md: output that arrives before the renderer subscribes is kept for its
// first subscriber. An in-Host observer (Herd pane status) that starts following the terminal first
// must not take that output. Row 1579 real-app runs showed a new terminal without its first prompt
// when the observer won the race. Real /bin/sh in node-pty with a scratch HOME.
//   pnpm exec tsx --test packages/services/test/terminalObserverBuffer.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createTerminalService } from "../src/terminal/terminalService.js";
import type { ISettingService } from "../src/setting/setting.js";

const SCRATCH = mkdtempSync(join(tmpdir(), "orvlet-terminal-observer-"));
process.env.HOME = SCRATCH;
process.env.ENV = "";
process.env.PS1 = "observer-prompt$ ";
process.env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
process.env.SHELL = "/bin/sh";

after(() => {
  rmSync(SCRATCH, { recursive: true, force: true });
});

const settings = { get: async () => ({}) } as unknown as ISettingService;

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${label}`);
}

test("an observer that subscribes first leaves the startup output for the renderer's subscription", async () => {
  const service = createTerminalService({ settingService: settings });
  const created = await service.create({ cols: 80, rows: 24, cwd: SCRATCH });
  try {
    let observed = "";
    const observer = service.observeDynamicData(created.id)((data) => {
      observed += data;
    });
    await waitFor(() => observed.includes("observer-prompt$"), "the shell's first prompt");
    let rendered = "";
    const subscription = service.onDynamicData(created.id)((data) => {
      rendered += data;
    });
    assert.ok(rendered.includes("observer-prompt$"), `renderer received the buffered prompt: ${JSON.stringify(rendered)}`);
    // Later output reaches both, exactly once each.
    await service.write({ id: created.id, data: "echo OBSERVER-$((6*7))\r" });
    await waitFor(() => rendered.includes("OBSERVER-42") && observed.includes("OBSERVER-42"), "command output");
    assert.equal(rendered.split("OBSERVER-42").length, observed.split("OBSERVER-42").length);
    subscription.dispose();
    observer.dispose();
  } finally {
    await service.dispose({ id: created.id });
    service.disposeAll();
  }
});

test("an observer does not make a terminal look attached to a renderer", async () => {
  const service = createTerminalService({ settingService: settings });
  const created = await service.create({ cols: 80, rows: 24, cwd: SCRATCH });
  try {
    const observer = service.observeDynamicData(created.id)(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 300));
    let rendered = "";
    const subscription = service.onDynamicData(created.id)((data) => {
      rendered += data;
    });
    await waitFor(() => rendered.includes("observer-prompt$"), "buffered prompt for the late renderer");
    subscription.dispose();
    observer.dispose();
  } finally {
    await service.dispose({ id: created.id });
    service.disposeAll();
  }
});
