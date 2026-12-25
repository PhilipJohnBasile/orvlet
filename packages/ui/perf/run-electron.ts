// Electron target: replays the bundled scenarios in a real, visible Electron BrowserWindow (GPU compositing, system fonts)
// on a throwaway user-data directory. It never starts Orvlet and reads no user data.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bundleBrowserEntry } from "./run-chromium.js";
import type { RunResult, ScenarioName } from "./scenarios.js";

const here = dirname(fileURLToPath(import.meta.url));

export async function runInElectron(
  scenarios: readonly ScenarioName[], runs: number, options: { throttle: number | null },
  onRun: (name: ScenarioName, result: RunResult, index: number) => void,
): Promise<{ userAgent: string }> {
  const require = createRequire(join(here, "../../desktop/package.json"));
  const { _electron } = require("playwright-core") as typeof import("playwright-core");
  const executablePath = require("electron") as string;
  const code = await bundleBrowserEntry();
  const dir = await mkdtemp(join(tmpdir(), "orvlet-perf-electron-"));
  const main = join(dir, "main.cjs");
  await writeFile(main, `const { app, BrowserWindow } = require("electron");
app.setPath("userData", ${JSON.stringify(join(dir, "profile"))});
app.whenReady().then(() => { const w = new BrowserWindow({ width: 1280, height: 900, show: true, webPreferences: { backgroundThrottling: false } }); w.loadURL("data:text/html,<!doctype html><html><body></body></html>"); });
app.on("window-all-closed", () => app.quit());
`);
  await writeFile(join(dir, "package.json"), '{"name":"orvlet-perf-electron","main":"main.cjs"}');
  const app = await _electron.launch({ executablePath, args: ["--use-mock-keychain", dir], cwd: resolve(here, "..") });
  try {
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.addScriptTag({ content: code });
    if (errors.length) throw new Error(`Page error: ${errors[0]}`);
    if (options.throttle && options.throttle > 1) {
      const session = await page.context().newCDPSession(page);
      await session.send("Emulation.setCPUThrottlingRate", { rate: options.throttle });
    }
    for (const name of scenarios) {
      for (let i = 0; i <= runs; i += 1) {
        const result = (await page.evaluate((n) => (window as unknown as { __runScenario(n: string): Promise<unknown> }).__runScenario(n), name)) as RunResult;
        if (i > 0) onRun(name, result, i - 1);
      }
    }
    return { userAgent: await page.evaluate(() => navigator.userAgent) };
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
}
