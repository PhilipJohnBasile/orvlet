import { appendFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTui } from "../../../tui/src/tui.tsx";
import * as tuiRuntime from "@orvlet/tui";
import { createTuiMarkdownRasterizer } from "../../src/tui-markdown-rasterizer.js";
import { markdownBrowserOptions, type launchMarkdownBrowser } from "../../src/tui-markdown-raster-launch.js";
import { loadCliPlaywrightChromium } from "../../src/sea-playwright-runtime.js";

const workspaceDirectory = process.env.ORVLET_FIXTURE_WORKSPACE;
const browserExecutable = process.env.ORVLET_FIXTURE_BROWSER;
if (!workspaceDirectory) throw new Error("Disposable fixture workspace is required.");
if (!browserExecutable) throw new Error("ORVLET_FIXTURE_BROWSER names the installed browser to qualify.");
const fence = "`".repeat(3);
const reply = [
  "GRAPHICS_READY",
  "",
  `${fence}mermaid`,
  "flowchart TD",
  "  Start[Start] --> Check{Ready?}",
  "  Check -->|yes| Ship[Ship it]",
  "  Check -->|no| Fix[Fix it]",
  "  Fix --> Check",
  fence,
  "",
  "$$\\int_0^1 x^2\\,dx = \\frac{1}{3}$$",
  "",
  "- [ ] open item",
].join("\n");

/**
 * Test-only launcher. On macOS the shared Seatbelt wrapper makes Chromium abort at startup, so this
 * fixture starts the same installed browser with the production option set (Chromium sandbox on,
 * offline context, private profile, no permissions) but without the outer wrapper. It qualifies the
 * layout/PNG/TUI projection pipeline only; it is never used by the product.
 */
const launch: typeof launchMarkdownBrowser = async () => {
  if (process.env.ORVLET_FIXTURE_LOG) appendFileSync(process.env.ORVLET_FIXTURE_LOG, `launch ${Date.now()}\n`);
  const playwright = await loadCliPlaywrightChromium();
  const directory = await mkdtemp(join(tmpdir(), "orvlet-markdown-fixture-"));
  await mkdir(join(directory, "profile"), { mode: 0o700 });
  const context = await playwright.chromium.launchPersistentContext(
    join(directory, "profile"),
    markdownBrowserOptions(browserExecutable, { ...process.env, TMPDIR: directory }),
  );
  return {
    context,
    async dispose() {
      await context.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
};

const markdownRasterizer = createTuiMarkdownRasterizer({
  contract: tuiRuntime,
  assetManifestUrl: tuiRuntime.getTuiMarkdownRasterAssetManifestUrl(),
  settings: Promise.resolve({ mode: "auto", browserExecutable }),
  env: process.env,
  launch,
});
if (process.env.ORVLET_FIXTURE_LOG) {
  const original = markdownRasterizer.render.bind(markdownRasterizer);
  markdownRasterizer.render = async (request, signal) => {
    const result = await original(request, signal);
    appendFileSync(process.env.ORVLET_FIXTURE_LOG!, `render ${request.kind} w=${request.widthCells} -> ${result.status}${"reason" in result ? ` ${result.reason}` : ""}${"width" in result ? ` ${result.width}x${result.height}` : ""}\n`);
    return result;
  };
}
const code = await runTui({
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  noColor: false,
  theme: "dark",
  workspaceDirectory,
  initialMode: "build",
  initialModel: "fixture/model",
  markdownRasterizer,
  initialResult: {
    response: "",
    restoredMessages: [
      { role: "user", content: "Draw it." },
      { role: "agent", content: reply },
    ],
  },
  submitPrompt: async () => ({ response: "Fixture submitted." }),
});
await markdownRasterizer.dispose();
process.exit(code);
