// Exercise selection and disclosure while the real renderer receives new immutable tool rows.
import { assert, runRealApp, sendMessage, waitFor } from "./trd-real-app-common.mjs";

const gate = Promise.withResolvers();
const read = (id, file_path) => ({ toolCall: { id, name: "Read", arguments: { file_path } } });
const phrase = "cobalt-plover";
const streamPath = "slowly-read.ts";
const pieces = ['{"file_path":"', ...streamPath, '"}'];
await runRealApp({
  name: "desktop-find-stream",
  scope: "Real Electron Find with two earlier tool results and a scripted stream of Read argument deltas",
  files: { "first.ts": phrase, "second.ts": phrase, [streamPath]: "third-read-done" },
  script: [
    read("stable_one", "first.ts"), read("stable_two", "second.ts"), { text: ["Initial reads complete."] },
    { ...read("stream_three", streamPath), argumentPieces: { pieces, pauseMs: 130, hold: { after: 1, until: gate.promise } } },
    { text: ["Stream finished."] },
  ],
  modelOptions: { skipMemoryExtraction: true },
  run: async ({ page, model, check, shot }) => {
    page.setDefaultTimeout(12_000);
    try {
      await sendMessage(page, "Read two files and summarize.", "Initial reads complete.");
      await page.getByTestId("v4-composer-stop").waitFor({ state: "hidden" });
      await sendMessage(page, "Read the last file.");
      await waitFor(() => model.turnRequests.length >= 4, "streaming Read request", 30000);
      await page.keyboard.press(process.platform === "darwin" ? "Meta+f" : "Control+f");
      const input = page.getByPlaceholder("Search messages…");
      await input.fill(phrase);
      const status = input.locator('..').locator('[role="status"]');
      await waitFor(async () => (await status.textContent()) === "1/2", "two initial results");
      await input.press("Enter");
      const active = page.locator('[data-tool-call-id="stable_two"] [data-conversation-find-excerpt] mark');
      await active.waitFor();
      await waitFor(async () => (await status.textContent()) === "2/2", "second selected result");
      await page.waitForFunction(() => CSS.highlights?.get("orvlet-v4-conversation-find-active")?.size === 1);
      await shot("before-stream");
      await status.evaluate((counter, needle) => {
        const probe = { frames: 0, wrong: [], counters: [], running: true };
        const sample = () => {
          if (!probe.running) return;
          const value = counter.textContent;
          if (probe.counters.at(-1) !== value) probe.counters.push(value);
          const range = [...(CSS.highlights.get("orvlet-v4-conversation-find-active") ?? [])][0];
          const card = range?.startContainer.parentElement?.closest("[data-tool-call-id]")?.dataset.toolCallId;
          probe.frames++;
          if (value !== "2/2" || card !== "stable_two" || range?.toString() !== needle) {
            probe.wrong.push({ frame: probe.frames, value, card });
          }
          requestAnimationFrame(sample);
        };
        window.__findStreamProbe = probe;
        requestAnimationFrame(sample);
      }, phrase);
      gate.resolve();
      await page.getByText("Stream finished.", { exact: true }).waitFor({ timeout: 45_000 });
      await page.waitForTimeout(250);
      const result = await page.evaluate(() => {
        const probe = window.__findStreamProbe;
        probe.running = false;
        delete window.__findStreamProbe;
        return probe;
      });
      assert.ok(model.turnRequests.some((request) => request.messages.some((entry) =>
        entry.role === "tool" && JSON.stringify(entry).includes("third-read-done"))));
      assert.ok(result.frames >= 5);
      assert.deepEqual(result.counters, ["2/2"]);
      assert.deepEqual(result.wrong, []);
      await check("The selected occurrence and its highlight stay on the earlier tool through streaming and completion",
        { ...result, chunks: pieces.length, modelTurns: model.turnRequests.length });
      await shot("after-stream");
      await input.press("Escape");
      await active.waitFor({ state: "detached" });
    } finally {
      gate.resolve();
    }
  },
});
