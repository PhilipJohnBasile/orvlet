#!/usr/bin/env node
// Runs the engine's quality suite against one model on the Orvlet engine and prints the failed answers (diagnosis, not a benchmark).
// Usage: node scripts/quality-probe.mjs <engine binary> <model folder> <out.json>
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [binary, folder, out] = process.argv.slice(2);
const token = randomBytes(32).toString("hex");
const child = spawn(binary, [], { stdio: ["pipe", "pipe", "inherit"] });
let ready; const readyP = new Promise((r) => (ready = r));
const waiting = new Map();
createInterface({ input: child.stdout }).on("line", (l) => { let m; try { m = JSON.parse(l); } catch { return; } if (m.type === "ready") ready(m); if (m.type === "response") waiting.get(m.id)?.(m); });
let n = 0;
const control = (method, params) => new Promise((resolve, reject) => { const id = String(++n); waiting.set(id, (m) => (m.ok ? resolve(m.result) : reject(new Error(m.error.message)))); child.stdin.write(`${JSON.stringify({ type: "request", id, method, params })}\n`); });
child.stdin.write(`${JSON.stringify({ type: "hello", protocol: 1, token, options: { idleUnloadSeconds: 0, promptReuse: false, libraryFolders: [{ id: "bench", path: folder }] } })}\n`);
const { port } = await readyP;
const keyDir = mkdtempSync(join(tmpdir(), "quality-probe-"));
try {
  await control("load", { model: "library/bench/_root" });
  writeFileSync(join(keyDir, "key"), token);
  const run = execFileSync(binary, ["quality", "--base-url", `http://127.0.0.1:${port}/v1`, "--model", "library/bench/_root", "--api-key-file", join(keyDir, "key"), "--max-context", "20000", "--show-failures", "yes"], { encoding: "utf8", timeout: 2400000 });
  const receipt = JSON.parse(run.trim().split("\n").at(-1));
  writeFileSync(out, JSON.stringify(receipt, null, 2));
  console.log(JSON.stringify({ passed: receipt.passed, total: receipt.total, byCategory: receipt.byCategory, failedAnswers: receipt.failedAnswers }, null, 2));
} finally { rmSync(keyDir, { recursive: true, force: true }); child.stdin.end(); setTimeout(() => child.kill(), 2000); }
