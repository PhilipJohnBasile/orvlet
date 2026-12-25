// Exercise real tool grouping and window-bar fit in an isolated, CPU-only desktop.
import { assert, runRealApp, sendMessage, waitFor } from "./trd-real-app-common.mjs";

const secret = "sk-proj-Q7rT2mX9vLp4Kd8Wz3Hn6Yb1";
const word = "amber-needle";
const first = "read-one.ts";
const second = "read-zebrafish.ts";
const read = (id, path) => ({ toolCall: { id, name: "Read", arguments: { file_path: path } } });

await runRealApp({
  name: "desktop-find-council",
  scope: "Real Electron with two scripted file reads, temporary search disclosure, focus and window bar resizing",
  files: { [first]: "export const a = 1;", [second]: `export const note = "${word}";\nTOKEN=${secret}\n` },
  script: [read("call_file1", first), read("call_file2", second), { text: ["Both reads finished."] }],
  modelOptions: { skipMemoryExtraction: true },
  run: async ({ app, page, model, check, shot }) => {
    const by = (id) => page.getByTestId(id);
    page.setDefaultTimeout(9000);
    await sendMessage(page, "Inspect two project files, then report completion.", "Both reads finished.");
    assert.ok(model.turnRequests.some((request) => request.messages.some((entry) =>
      entry.role === "tool" && JSON.stringify(entry).includes(word))), "the second Read returned the search target");
    const originalRequests = model.turnRequests.length;
    const card = page.locator('[data-tool-call-id="call_file2"]').first();
    const count = await card.count();
    await shot("before-find");
    await page.keyboard.press(process.platform === "darwin" ? "Meta+f" : "Control+f");
    const input = page.getByPlaceholder("Search messages…");
    await input.waitFor();
    const activeHit = () => page.evaluate(() => {
      const highlight = CSS.highlights?.get("orvlet-v4-conversation-find-active");
      const range = highlight ? [...highlight][0] : null;
      if (!range) return null;
      const rect = range.getBoundingClientRect();
      const node = range.startContainer;
      const target = node.nodeType === 1 ? node : node.parentElement;
      return {
        text: range.toString(), width: rect.width, onScreen: rect.bottom > 0 && rect.top < innerHeight,
        card: target?.closest("[data-tool-call-id]")?.getAttribute("data-tool-call-id"),
        button: Boolean(target?.closest("button")), excerpt: Boolean(target?.closest("[data-conversation-find-excerpt]")),
      };
    });
    for (const query of [second, word]) {
      await input.fill(query);
      await waitFor(async () => {
        const hit = await activeHit();
        return hit?.text === query && hit.width > 0 && hit.onScreen && hit.card === "call_file2";
      }, "visible exact hit inside grouped Read: " + query, 9000);
      const hit = await activeHit();
      if (query === second) assert.ok(hit.button, "the actual file chip is highlighted");
      else assert.ok(hit.excerpt, "masked body excerpt is highlighted");
      assert.equal((await page.locator("body").innerText()).includes(secret), false);
      await check("Find reveals " + query + " in the correct card", { hit, initialCardCount: count });
      await shot(query);
    }
    await input.fill(secret);
    await waitFor(async () => !(await activeHit()) && !(await page.locator("[data-conversation-find-excerpt]").count()), "no hit for a secret");
    await input.fill(word);
    await waitFor(async () => (await activeHit())?.text === word, "excerpt returns");
    await input.press("Escape");
    await waitFor(async () => !(await activeHit()) && !(await page.locator("[data-conversation-find-excerpt]").count()) &&
      await card.count() === count, "restored original disclosure");
    assert.equal(model.turnRequests.length, originalRequests);
    await check("No secret match, no additional model request and Find restores the prior disclosure");
    const toggle = by("workspace-council-drawer-toggle").first();
    const more = by("workspace-header-more-menu").first();
    const sidebar = page.getByRole("button", { name: "Toggle sidebar", exact: true }).first();
    if (await page.locator('[data-workspace-sidebar-panel="true"]').first().isVisible()) await sidebar.click();
    const dimensions = [];
    for (const width of [1400, 1152, 1121, 1120, 1024, 900, 800]) {
      await app.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0].setContentSize(w, 880), width);
      await page.waitForTimeout(350);
      const metrics = await toggle.evaluate((button) => {
        const bar = button.closest("[data-window-bar]");
        const fallback = bar.querySelector('[data-window-bar-council-access="true"]');
        const title = bar.querySelector("[data-window-bar-title]");
        return { width: bar.clientWidth, overflow: bar.scrollWidth - bar.clientWidth, title: title?.getBoundingClientRect().width,
          toggle: button.getBoundingClientRect().width, more: fallback?.getBoundingClientRect().width ?? 0 };
      });
      assert.ok(metrics.toggle || metrics.more, "Council must be accessible at " + width);
      assert.ok(metrics.overflow <= 1, "the bar fits at " + width + ": " + JSON.stringify(metrics));
      dimensions.push(metrics);
    }
    await check("Council remains reachable while the window bar shrinks", { dimensions });
    assert.ok(!(await toggle.isVisible()) && await more.isVisible(), "the narrowest size exercises the More fallback");
    await more.click();
    await by("workspace-header-more-workbench-council").click();
    const panel = by("workspace-council-drawer-panel");
    await panel.waitFor();
    await waitFor(async () => panel.evaluate((node) => node.contains(document.activeElement)), "focus enters the drawer");
    await page.waitForTimeout(220);
    assert.ok(await panel.evaluate((node) => node.contains(document.activeElement)), "menu dismissal leaves focus in Council");
    await shot("council");
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden" });
    assert.ok(await more.evaluate((node) => node === document.activeElement));
    await check("More opens Council and regains keyboard focus on Escape");
  },
});
