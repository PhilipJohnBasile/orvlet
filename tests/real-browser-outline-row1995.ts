// Real agent-loop arm of row 1995 (specs/browser-use.md "Structure-first page observation, pixels on
// request"): the built CLI, headless managed Chromium and a real local model on a local shop page.
// Run A asks for a structural outline only; run B asks for a screenshot. The recording proxy shows
// whether any image reached the model in each run.
// Run: ORVLET_REAL_MODEL_ENDPOINT=http://127.0.0.1:<port>/v1 node --import tsx tests/real-browser-outline-row1995.ts [out.json]
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { createRealModelHome, startRecordingProxy, summarize, type RecordingProxy } from "./support/realLocalModel.ts";

const ENDPOINT = process.env.ORVLET_REAL_MODEL_ENDPOINT;
if (!ENDPOINT) throw new Error("Set ORVLET_REAL_MODEL_ENDPOINT to an http loopback /v1 URL.");
const MODEL = process.env.ORVLET_REAL_MODEL_ID ?? "orvlet-test-qwen3-8b";
const CLI = process.env.ORVLET_CLI_BIN ?? join(import.meta.dirname, "..", "apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const exec = promisify(execFile);

const product = (index: number) => `<article class="card"><h3>Product ${index}</h3><p>${"A durable field note. ".repeat(10)}</p><button>Add ${index}</button></article>`;
const page = `<!doctype html><html><head><meta charset="utf-8"><title>Outline shop</title></head><body><main><h1>Shop</h1><nav><a href="/men">Men</a> <a href="/women">Women</a></nav><form><input name="q" placeholder="Search"><button>Go</button></form><section>${Array.from({ length: 40 }, (_, index) => product(index + 1)).join("")}</section></main></body></html>`;
const server = createServer((_request, response) => response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page));
await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

function imagesIn(exchange: { body: Record<string, unknown> }): boolean {
  return JSON.stringify(exchange.body).includes('"type":"image"') || JSON.stringify(exchange.body).includes('"image_url"');
}

async function run(prompt: string, proxy: RecordingProxy): Promise<{ code: number; stdout: string; stderr: string; toolCalls: string[]; images: number; sawOutline: boolean; sawScreenshot: boolean; exchanges: number; offeredTools: string[]; toolResults: string[] }> {
  const home = await createRealModelHome(proxy.port, {
    modelIds: [MODEL],
    properties: { [MODEL]: { contextWindow: 32_768, promptProfile: "compact", supportsToolCall: true } },
    prefix: "orvlet-browser-outline-",
  });
  const before = proxy.exchanges.length;
  let stdout = "";
  let stderr = "";
  let code = 0;
  try {
    const out = await exec(process.execPath, [CLI, "-p", prompt, "--browser-use=headless", "--browser-executable", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "--mode", "yolo", "--json", "--cwd", home.workspace], {
      env: { ...home.env, ORVLET_REAL_MODEL_ENDPOINT: undefined, ORVLET_REAL_MODEL_ID: undefined },
      timeout: 600_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    stdout = out.stdout;
    stderr = out.stderr;
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    code = failure.code ?? 1;
    stdout = failure.stdout ?? "";
    stderr = failure.stderr ?? "";
  } finally {
    await home.cleanup();
  }
  const exchanges = proxy.exchanges.slice(before);
  return {
    code,
    stdout: stdout.slice(-1_500),
    stderr: stderr.slice(-1_500),
    toolCalls: exchanges.flatMap((exchange) => exchange.toolCalls.map((call) => call.name)),
    images: exchanges.filter(imagesIn).length,
    sawOutline: exchanges.some((exchange) => JSON.stringify(exchange.body).includes("link[") && JSON.stringify(exchange.body).includes("Product 1")),
    sawScreenshot: exchanges.some((exchange) => JSON.stringify(exchange.body).includes("screenshot")),
    exchanges: exchanges.length,
    toolResults: exchanges.slice(1, 4).map((exchange) => {
      const messages = ((exchange.body as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? []).filter((message) => message.role === "tool");
      return JSON.stringify(messages.at(-1)?.content ?? null).slice(0, 700);
    }),
    offeredTools: [...new Set(exchanges.flatMap((exchange) => ((exchange.body as { tools?: Array<{ function?: { name?: string }; name?: string }> }).tools ?? []).map((tool) => tool.function?.name ?? tool.name ?? "?")))],
  };
}

// The exact bootstrap of skills/control-browser/SKILL.md: the private-path guard only admits this shape.
const bootstrap = [
  "const browserPluginRoot = process.env.ORVLET_PLUGIN_ROOT;",
  "if (!browserPluginRoot) {",
  '  throw new Error("Browser plugin root is unavailable in the node_repl host");',
  "}",
  'const { join } = await import("node:path");',
  'const { pathToFileURL } = await import("node:url");',
  "const browserClientUrl = pathToFileURL(",
  '  join(browserPluginRoot, "scripts", "browser-client.mjs"),',
  ").href;",
  "const { setupBrowserRuntime } = await import(browserClientUrl);",
  "await setupBrowserRuntime({ globals: globalThis });",
].join("\n");
const cell = (last: string): string => [
  bootstrap,
  "const browser = await agent.browsers.getDefault();",
  "const tab = await browser.tabs.new();",
  `await tab.goto(${JSON.stringify(url)});`,
  'await tab.playwright.waitForLoadState({ state: "domcontentloaded" });',
  last,
].join("\n");
const ask = (last: string, question: string): string =>
  `Call the mcp__node_repl__js tool (not WebFetch, not Bash) once, passing exactly this text as its code argument, character for character:\n\n${cell(last)}\n\n${question}`;
const proxy = await startRecordingProxy(ENDPOINT);
const report: Record<string, unknown> = { row: 1995, model: MODEL, url, runs: {} };
try {
  report.runs = {
    outline: await run(ask("await tab.outline();", "Then tell me how many products the page lists."), proxy),
    screenshot: await run(ask("await tab.screenshot();", "Then tell me what the tool returned."), proxy),
  };
  report.exchanges = proxy.exchanges.slice(-40).map(summarize);
} finally {
  server.close();
  await proxy.close();
}
const text = JSON.stringify(report, null, 2);
console.log(text);
if (process.argv[2]) await writeFile(process.argv[2], `${text}\n`);
process.exit(0);
