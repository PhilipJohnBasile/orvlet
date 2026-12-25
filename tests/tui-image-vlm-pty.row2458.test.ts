// Run with: ORVLET_TEST_TUI_PTY=1 ORVLET_TEST_VLM_BASE_URL=http://127.0.0.1:18458/v1 ORVLET_TEST_VLM_MODEL=<id> \
//   pnpm exec tsx --test tests/tui-image-vlm-pty.row2458.test.ts
// Row 2458, real model: the production TUI in a pty attaches the pasteboard image with Ctrl+V and a local
// vision-language model (mlx-vlm server, SmolVLM) answers about the picture's colour. The pasteboard text is restored.
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cliBundleAvailable, isolatedEnv, providerConfig } from "./support/headlessServer.ts";
import { startTuiPty } from "./support/tuiPty.ts";

const base = process.env.ORVLET_TEST_VLM_BASE_URL;
const modelId = process.env.ORVLET_TEST_VLM_MODEL;
const enabled = process.env.ORVLET_TEST_TUI_PTY === "1" && cliBundleAvailable && process.platform === "darwin" && !!base && !!modelId;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGO4IydHEmIY1TCqYfhqAACaMxgQdGu1YAAAAABJRU5ErkJggg==", "base64");
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

test("real TUI pty + real local VLM: the pasted image is described", { skip: !enabled, timeout: 600_000 }, async (t) => {
  const savedText = execFileSync("pbpaste", { encoding: "utf8" });
  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-vlm-pty-")));
  const workspace = join(home, "project");
  let tui: ReturnType<typeof startTuiPty> | undefined;
  try {
    await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
    await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
    await mkdir(workspace, { recursive: true });
    const url = new URL(base!);
    const config = providerConfig(Number(url.port));
    config.config.providerConfigRules.providerRules[0]!.config.personalModelIds = [modelId!];
    config.config.defaultModelSelection = { providerId: "fixture", modelId: modelId! };
    config.config.modelConfigRules.providerModelRules = [{ providerId: "fixture", modelId: modelId!, config: { properties: { contextWindow: 8192, inputFormat: { supportsImage: true } } } }] as never;
    await writeFile(join(home, ".orvlet", "v2", "provider_config.json"), JSON.stringify(config));
    const pngPath = join(home, "pixel.png");
    await writeFile(pngPath, PNG);
    execFileSync("osascript", ["-e", `set the clipboard to (read (POSIX file "${pngPath}") as «class PNGf»)`]);

    tui = startTuiPty({ env: isolatedEnv(home), cwd: workspace });
    const screen = () => tui!.screen().replace(/\s+/gu, " ");
    const until = async (pattern: RegExp, ms: number) => {
      const started = Date.now();
      while (!pattern.test(screen())) {
        if (Date.now() - started > ms) throw new Error(`Timed out waiting for ${pattern}.\n${tui!.screen()}`);
        await pause(250);
      }
    };
    await until(/Type a prompt/u, 60_000);
    tui.write("\u0016");
    await until(/\[image #1\]/u, 20_000);
    tui.write("What colour is this picture? Answer in one word.");
    await pause(300);
    tui.write("\r");
    await until(/Answer in one word\.[\s\S]*\b(red|pink|orange|crimson|maroon)\b/iu, 300_000);
    await writeFile(process.env.ORVLET_TEST_SCREEN_OUT ?? join(home, "screen.txt"), tui.screen());
    t.diagnostic(`screen: ${screen()}`);
  } finally {
    execFileSync("pbcopy", { input: savedText });
    tui?.kill();
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
