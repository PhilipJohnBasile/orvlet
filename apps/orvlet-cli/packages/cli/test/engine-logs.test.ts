// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/engine-logs.test.ts
// `orvlet engine logs` (specs/orvlet-engine.md, "Live log stream"): the recent entries, --stats,
// --json, the default path, argument refusals, and --follow printing appended entries across a
// rotation and a file that appears later. Uses temporary files only; no engine runs.
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { parseEngineLogsArgs, resolveEngineLogPath, runEngineCommand } from "../src/engine-logs/command.js";

function entry(event: string, fields: Record<string, string | number>, second = 1): string {
  return `${JSON.stringify({ time: `2026-09-26T12:00:${String(second).padStart(2, "0")}.000Z`, level: "info", event, fields })}\n`;
}

const request = (second: number, tokensPerSecond: number) =>
  entry("request", { method: "POST", route: "/v1/chat/completions", model: "m", status: 200, outcome: "completed",
    promptTokens: 10, outputTokens: 5, ttftMs: 100, tokensPerSecond, durationMs: 400 }, second);

function capture() {
  const stream = new PassThrough();
  let text = "";
  stream.on("data", (chunk: Buffer) => {
    text += chunk.toString("utf8");
  });
  return { stream, text: () => text };
}

async function withDir(body: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-engine-logs-"));
  try {
    await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("arguments: logs only, bounded lines, unknown options refused", () => {
  assert.deepEqual(parseEngineLogsArgs(["logs", "-f", "--stats", "-n", "5"]), { follow: true, stats: true, json: false, lines: 5 });
  assert.deepEqual(parseEngineLogsArgs(["logs", "--lines=0", "--file=/x"]), { follow: false, stats: false, json: false, lines: 0, file: "/x" });
  assert.ok("error" in parseEngineLogsArgs(["logs", "--lines", "501"]));
  assert.ok("error" in parseEngineLogsArgs(["logs", "--tail"]));
  assert.ok("error" in parseEngineLogsArgs(["status"]));
  assert.ok("help" in parseEngineLogsArgs(["--help"]));
});

test("the default log is the desktop's data folder", async () => {
  await withDir(async (dir) => {
    assert.equal(resolveEngineLogPath({ HOME: dir }), join(dir, ".orvlet", "engine", "logs", "engine.log"));
    assert.equal(resolveEngineLogPath({ HOME: dir, ORVLET_DATA_BASE_DIR: "/data" }), "/data/.orvlet/engine/logs/engine.log");
    await mkdir(join(dir, ".orvlet", "v2"), { recursive: true });
    await writeFile(join(dir, ".orvlet", "v2", "setting.json"), JSON.stringify({ dataBaseDir: "/Volumes/Models" }));
    assert.equal(resolveEngineLogPath({ HOME: dir }), "/Volumes/Models/.orvlet/engine/logs/engine.log");
  });
});

test("prints the recent entries, as stats lines with --stats and raw with --json", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "engine.log");
    await writeFile(`${file}.1`, entry("engine.started", { port: 5 }, 0));
    await writeFile(file, entry("model.loaded", { model: "m" }, 1) + "not json\n" + request(2, 40) + request(3, 50));
    const plain = capture();
    assert.equal(await runEngineCommand({ argv: ["logs", "--file", file, "-n", "3"], stdout: plain.stream, stderr: plain.stream, env: {} }), 0);
    assert.deepEqual(plain.text().trim().split("\n").map((line) => line.split(" ").slice(0, 3).join(" ")), [
      "12:00:01.000 info model.loaded",
      "12:00:02.000 info request",
      "12:00:03.000 info request",
    ]);
    const stats = capture();
    await runEngineCommand({ argv: ["logs", "--file", file, "--stats"], stdout: stats.stream, stderr: stats.stream, env: {} });
    assert.match(stats.text(), /12:00:00\.000 info engine\.started port=5/u, "the rotated file fills in older entries");
    assert.match(stats.text(), /request POST \/v1\/chat\/completions · m · 200 completed · prompt 10 → 5 out · first token 100 ms · 40\.0 tok\/s/u);
    assert.match(stats.text(), /-- requests 2 · 10 tokens out · median first token 100 ms · median 45\.0 tok\/s\n$/u);
    const json = capture();
    await runEngineCommand({ argv: ["logs", "--file", file, "--json", "-n", "1"], stdout: json.stream, stderr: json.stream, env: {} });
    assert.equal(json.text(), request(3, 50));
    const missing = capture();
    assert.equal(await runEngineCommand({ argv: ["logs", "--file", join(dir, "none.log")], stdout: missing.stream, stderr: missing.stream, env: {} }), 0);
    assert.match(missing.text(), /No engine log at .* yet/u);
    const bad = capture();
    assert.equal(await runEngineCommand({ argv: ["logs", "--bogus"], stdout: bad.stream, stderr: bad.stream, env: {} }), 2);
  });
});

test("--follow prints appended entries, follows a rotation, and waits for a missing file", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "logs", "engine.log");
    const out = capture();
    const controller = new AbortController();
    const running = runEngineCommand({
      argv: ["logs", "--file", file, "--follow", "--stats", "-n", "0"],
      stdout: out.stream,
      stderr: out.stream,
      env: {},
      signal: controller.signal,
      pollMs: 20,
    });
    const until = async (pattern: RegExp) => {
      for (let attempt = 0; attempt < 200 && !pattern.test(out.text()); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.match(out.text(), pattern);
    };
    await until(/Waiting for/u);
    await mkdir(join(dir, "logs"), { recursive: true });
    await writeFile(file, request(1, 10));
    await until(/12:00:01\.000 info request POST/u);
    // A partial line is held until its newline arrives.
    const next = request(2, 20);
    await appendFile(file, next.slice(0, 20));
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.doesNotMatch(out.text(), /12:00:02/u);
    await appendFile(file, next.slice(20));
    await until(/12:00:02\.000 info request/u);
    // Rotation: the engine renames engine.log to engine.log.1 and starts a new file.
    await appendFile(file, request(3, 30));
    await rename(file, `${file}.1`);
    await writeFile(file, request(4, 40));
    await until(/12:00:04\.000 info request/u);
    assert.match(out.text(), /12:00:03\.000 info request/u, "nothing written just before the rotation is lost");
    controller.abort();
    assert.equal(await running, 0);
    assert.match(out.text(), /-- requests 4 · 20 tokens out · median first token 100 ms · median 25\.0 tok\/s\n$/u);
  });
});
