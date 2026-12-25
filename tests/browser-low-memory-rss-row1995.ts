// Real headless-Chromium memory measurement for row 1995 (specs/browser-use.md "Low-memory headless
// mode"): launch the same page with and without the managed lowMemory flags and sum the RSS of the
// browser's own process tree. Run: lane.sh gpu w66 -- timeout 900 tsx tests/browser-low-memory-rss-row1995.ts [out.json]
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import { managedChromiumArgs } from "../apps/orvlet-cli/packages/adapters/src/browser/launch-args.ts";

const run = promisify(execFile);

async function treeRssKb(rootPid: number): Promise<number> {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,rss="], { maxBuffer: 16 * 1024 * 1024 });
  const rows = stdout.trim().split("\n").map((line) => line.trim().split(/\s+/u).map(Number));
  const children = new Map<number, number[]>();
  const rss = new Map<number, number>();
  for (const [pid, ppid, kb] of rows) {
    if (!pid) continue;
    rss.set(pid, kb ?? 0);
    children.set(ppid!, [...(children.get(ppid!) ?? []), pid]);
  }
  let total = 0;
  const stack = [rootPid];
  const seen = new Set<number>();
  while (stack.length) {
    const pid = stack.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    total += rss.get(pid) ?? 0;
    stack.push(...(children.get(pid) ?? []));
  }
  return total;
}

const product = (index: number) => `<article class="card"><h3>Product ${index}</h3><p>${"A durable field note. ".repeat(12)}</p><button>Add ${index}</button></article>`;
const page = `<!doctype html><html><head><meta charset="utf-8"><title>Outline shop</title></head><body><main><h1>Shop</h1><nav><a href="/men">Men</a> <a href="/women">Women</a></nav><form><input name="q" placeholder="Search"><button>Go</button></form><section>${Array.from({ length: 60 }, (_, index) => product(index + 1)).join("")}</section></main></body></html>`;
const server = createServer((_request, response) => response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page));
await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

const CHROME = process.env.ORVLET_BROWSER_EXECUTABLE ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

async function measure(lowMemory: boolean): Promise<number> {
  const profile = await mkdtemp(join(tmpdir(), "orvlet-browser-rss-"));
  const context = await chromium.launchPersistentContext(profile, { headless: true, executablePath: CHROME, viewport: { width: 1280, height: 800 }, args: managedChromiumArgs({ lowMemory, platform: process.platform }) });
  try {
    const tab = context.pages()[0] ?? (await context.newPage());
    await tab.goto(url, { waitUntil: "load" });
    await tab.waitForTimeout(1_500);
    const { stdout } = await run("ps", ["-axo", "pid=,command="], { maxBuffer: 16 * 1024 * 1024 });
    const line = stdout.split("\n").find((entry) => entry.includes(`--user-data-dir=${profile}`));
    const pid = Number(line?.trim().split(/\s+/u)[0]);
    if (!Number.isInteger(pid) || pid <= 0) throw new Error("No browser pid");
    return Math.round((await treeRssKb(pid)) / 1024);
  } finally {
    await context.close();
    await rm(profile, { recursive: true, force: true });
  }
}

const samples: Array<{ lowMemory: boolean; mb: number[]; medianMb: number }> = [];
for (const lowMemory of [false, true]) {
  const mb: number[] = [];
  for (let attempt = 0; attempt < 2; attempt += 1) mb.push(await measure(lowMemory));
  samples.push({ lowMemory, mb, medianMb: mb.sort((left, right) => left - right)[Math.floor(mb.length / 2)]! });
}
server.close();
const result = { row: 1995, url, pageBytes: Buffer.byteLength(page), samples, savingMb: samples[0]!.medianMb - samples[1]!.medianMb };
const text = JSON.stringify(result, null, 2);
console.log(text);
if (process.argv[2]) await writeFile(process.argv[2], `${text}\n`);
