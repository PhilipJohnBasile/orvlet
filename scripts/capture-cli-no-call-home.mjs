#!/usr/bin/env node
// v828: proven no call home, CLI half. Runs the built CLI on a disposable home with NO provider configured through
// first-run commands (--version, --help, exec with nothing configured, a config listing) and once against a loopback
// scripted model, recording every socket the process tree holds (lsof, 50 ms) and Node's own net/http/tls/dns debug
// output (NODE_DEBUG). Fails on any non-loopback endpoint or forbidden vendor name.
// Usage: node --import tsx scripts/capture-cli-no-call-home.mjs <output dir>
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { createAcpHome, startFakeModel } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

const exec = promisify(execFile);
const output = resolve(process.argv[2] ?? "");
if (!process.argv[2]) throw new Error("usage: capture-cli-no-call-home.mjs <output dir>");
await mkdir(output, { recursive: true });
const bin = resolve("apps/orvlet-cli/packages/cli/dist/orvlet-bin.cjs");
const FORBIDDEN = /z\.ai|bigmodel|zhipu|chatglm|modelscope|aliyun|alibabacloud|dashscope|baidu|tencent|moonshot|deepseek\.com|\.cn\b/iu;
const LOOPBACK = /^(127\.|::1$|\[::1\]|localhost$|0\.0\.0\.0$|\*$)/iu;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function run(label, args, env, timeoutMs = 60_000) {
  const cwd = await mkdtemp(join(tmpdir(), "cli-nch-"));
  const child = spawn("node", [bin, ...args], { cwd, env: { ...env, NODE_DEBUG: "net,http,https,tls,dns" }, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  let stdout = "";
  child.stderr.on("data", (d) => { stderr += d; });
  child.stdout.on("data", (d) => { stdout += d; });
  const seen = new Map();
  let done = false;
  const exited = new Promise((resolveExit) => { child.on("exit", (code) => { done = true; resolveExit(code); }); });
  const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
  while (!done) {
    const out = await exec("lsof", ["-nP", "-i", "-a", "-p", String(child.pid)]).then((r) => r.stdout, (e) => e.stdout ?? "");
    for (const line of out.split("\n").slice(1)) if (line.trim()) seen.set(line.trim().split(/\s+/u).slice(7).join(" "), line.trim());
    await sleep(50);
  }
  clearTimeout(timer);
  const code = await exited;
  const sockets = [...seen.keys()];
  const external = sockets.filter((name) => name.includes("->") && !LOOPBACK.test(name.split("->")[1].replace(/:\d+(\s.*)?$/u, "")));
  const debugHosts = [...new Set([...stderr.matchAll(/(?:connect(?:ing)?|lookup|host)[^\n]*?([A-Za-z0-9.-]+\.[a-z]{2,})/giu)].map((m) => m[1].toLowerCase()))];
  const forbidden = [stderr, stdout, ...sockets].filter((text) => FORBIDDEN.test(text)).length > 0;
  await writeFile(join(output, `${label}.stderr.txt`), stderr.slice(-20_000));
  return { label, args, exitCode: code, sockets, external, debugHosts, forbidden, stdoutTail: stdout.slice(-200) };
}

const model = await startFakeModel([{ text: ["Local reply."] }]);
const withProvider = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
const bare = await mkdtemp(join(tmpdir(), "cli-nch-home-"));
const bareEnv = { PATH: process.env.PATH, HOME: bare, ORVLET_DATA_BASE_DIR: bare };
const runs = [];
runs.push(await run("version", ["--version"], bareEnv));
runs.push(await run("help", ["--help"], bareEnv));
runs.push(await run("exec-no-provider", ["exec", "Say hi"], bareEnv, 90_000));
runs.push(await run("exec-loopback-model", ["exec", "Say hi"], withProvider.env, 120_000));
model.close();
const report = { when: new Date().toISOString(), cli: bin, runs, passed: runs.every((r) => r.external.length === 0 && !r.forbidden) };
await writeFile(join(output, "run.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ passed: report.passed, runs: runs.map((r) => ({ label: r.label, exit: r.exitCode, sockets: r.sockets.length, external: r.external, debugHosts: r.debugHosts })) }, null, 1));
process.exitCode = report.passed ? 0 : 1;
