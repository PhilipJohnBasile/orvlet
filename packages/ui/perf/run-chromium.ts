// Chromium target: bundles browser-entry.tsx with esbuild and replays it in a local headless Chromium.
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";
import { STUBBED_MODULES } from "./stubs.js";
import type { RunResult, ScenarioName } from "./scenarios.js";

const here = dirname(fileURLToPath(import.meta.url));
const src = resolve(here, "../src");
const stubsFile = resolve(here, "stubs.tsx");

function stubPlugin(): Plugin {
  return {
    name: "perf-stubs",
    setup(b) {
      // Vite asset suffixes (?url, ?worker&url): the profile never loads those workers.
      b.onResolve({ filter: /\?(url|worker|raw)/ }, (args) => ({ path: args.path, namespace: "perf-asset" }));
      b.onLoad({ filter: /.*/, namespace: "perf-asset" }, () => ({ contents: 'export default "about:blank";', loader: "js" }));
      b.onResolve({ filter: /.*/ }, async (args) => {
        if (args.pluginData?.skip || args.kind === "entry-point") return undefined;
        const resolved = await b.resolve(args.path, { resolveDir: args.resolveDir, kind: args.kind, pluginData: { skip: true } });
        if (resolved.errors.length || !resolved.path.startsWith(src)) return undefined;
        const key = resolved.path.slice(src.length + 1).replace(/\.(tsx?|jsx?)$/u, "");
        if (!(key in STUBBED_MODULES)) return resolved;
        return { path: key, namespace: "perf-stub" };
      });
      b.onLoad({ filter: /.*/, namespace: "perf-stub" }, (args) => ({
        contents: `export { ${Object.keys(STUBBED_MODULES[args.path]!).join(", ")} } from ${JSON.stringify(stubsFile)};`,
        loader: "ts",
        resolveDir: here,
      }));
    },
  };
}

export async function bundleBrowserEntry(): Promise<string> {
  const result = await build({
    entryPoints: [resolve(here, "browser-entry.tsx")],
    bundle: true, write: false, format: "iife", platform: "browser", target: "es2022", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"development"', global: "globalThis" },
    alias: { "@": src },
    loader: { ".css": "empty", ".png": "dataurl", ".svg": "dataurl", ".jpg": "dataurl", ".webp": "dataurl", ".woff2": "dataurl", ".wasm": "dataurl" },
    plugins: [stubPlugin()], logLevel: "error", absWorkingDir: resolve(here, ".."),
  });
  return result.outputFiles[0]!.text;
}

export interface ChromiumOptions { throttle: number | null; executablePath?: string }

export async function findChromium(explicit?: string): Promise<string | undefined> {
  const candidate = explicit ?? process.env.ORVLET_CHROMIUM_PATH;
  if (candidate) return existsSync(candidate) ? candidate : undefined;
  const require = createRequire(join(here, "../../desktop/package.json"));
  const { chromium } = require("playwright-core") as typeof import("playwright-core");
  const path = chromium.executablePath();
  if (existsSync(path)) return path;
  // The pinned build is absent: take the newest headless shell Playwright cached locally.
  const cache = process.platform === "darwin" ? join(homedir(), "Library/Caches/ms-playwright") : join(homedir(), ".cache/ms-playwright");
  const shells = existsSync(cache) ? readdirSync(cache).filter((d) => d.startsWith("chromium_headless_shell-")).sort().reverse() : [];
  for (const dir of shells) {
    for (const sub of readdirSync(join(cache, dir)).filter((d) => d.startsWith("chrome-headless-shell"))) {
      const binary = join(cache, dir, sub, "chrome-headless-shell");
      if (existsSync(binary)) return binary;
    }
  }
  return undefined;
}

export async function runInChromium(
  scenarios: readonly ScenarioName[], runs: number, options: ChromiumOptions,
  onRun: (name: ScenarioName, result: RunResult, index: number) => void,
): Promise<{ userAgent: string }> {
  const executablePath = await findChromium(options.executablePath);
  if (!executablePath) throw new Error("No local Chromium found (set ORVLET_CHROMIUM_PATH or --chromium-path).");
  const require = createRequire(join(here, "../../desktop/package.json"));
  const { chromium } = require("playwright-core") as typeof import("playwright-core");
  const code = await bundleBrowserEntry();
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.setContent("<!doctype html><html><body></body></html>");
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
    await browser.close();
  }
}
