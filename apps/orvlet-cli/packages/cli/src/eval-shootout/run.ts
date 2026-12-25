// `orvlet eval --shootout` (specs/coding-shootout.md): five coding tasks on a repository for each chosen local
// model endpoint, each run by the real headless agent (`exec`) in a throwaway copy, scored by running the repository's own
// checks. Reports time to passing check, tool calls, failed attempts and tokens. Loopback endpoints only.
import { spawn, spawnSync } from "node:child_process";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FIXTURE_FILES, SHOOTOUT_TASKS, type ShootoutTask } from "./fixture.js";

export interface ShootoutEndpoint { name: string; baseUrl: string; model: string; contextWindow: number; engine: string; quant?: string }

export interface ShootoutTaskResult {
  task: ShootoutTask["id"];
  passed: boolean;
  seconds: number;
  /** Seconds until the check passed; null when it did not pass. */
  secondsToPass: number | null;
  toolCalls: number;
  failedToolCalls: number;
  /** Failed tool calls plus one when the final check failed. */
  failedAttempts: number;
  tokens: number;
  exitCode: number | null;
  note?: string;
}

export interface ShootoutModelReport { endpoint: string; model: string; engine?: string; quant?: string; tasks: ShootoutTaskResult[]; passed: number; totalSeconds: number; totalToolCalls: number; totalTokens: number }

/** `name=http://127.0.0.1:8080/v1[#model[#contextWindow[#engine[#quant]]]]` */
export function parseEndpoint(spec: string): ShootoutEndpoint {
  const eq = spec.indexOf("=");
  if (eq < 1) throw new Error(`--shootout-endpoint must look like name=http://127.0.0.1:PORT/v1[#model], got "${spec}".`);
  const [url = "", model = "local", ctx = "32768", engine = "local", quant = ""] = spec.slice(eq + 1).split("#");
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
    throw new Error("The shootout only talks to loopback endpoints (http://127.0.0.1:PORT/v1).");
  }
  return { name: spec.slice(0, eq), baseUrl: url.replace(/\/+$/u, ""), model, contextWindow: Number(ctx) || 32768, engine, ...(quant ? { quant } : {}) };
}

/**
 * An endpoint that needs a bearer key (the Orvlet Engine does) is reached through a loopback forwarder that adds the key from
 * `ORVLET_SHOOTOUT_KEY_<NAME>`: the key never enters the agent's provider config or the credential store.
 */
async function keyForwarder(target: string, key: string): Promise<{ url: string; server: Server }> {
  const base = new URL(target);
  const server = createServer((req, res) => {
    const upstream = httpRequest({ host: base.hostname, port: base.port, method: req.method, path: req.url, headers: { ...req.headers, host: base.host, authorization: `Bearer ${key}` } }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    upstream.on("error", () => res.writeHead(502).end());
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}${base.pathname.replace(/\/+$/u, "")}`, server };
}

async function writeRepo(dir: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
}

async function listSrc(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listSrc(full)));
    else out.push(full);
  }
  return out;
}

async function extraOk(task: ShootoutTask, repo: string): Promise<boolean> {
  if (task.extra === "single-clamp") {
    let count = 0;
    for (const file of await listSrc(join(repo, "src"))) count += (await readFile(file, "utf8")).match(/function\s+clamp\s*\(|const\s+clamp\s*=/gu)?.length ?? 0;
    return count === 1;
  }
  if (task.extra === "three-tests") {
    const text = await readFile(join(repo, "tests/slug.test.js"), "utf8").catch(() => "");
    return (text.match(/\btest\s*\(/gu)?.length ?? 0) >= 3 && text.includes("slugify");
  }
  return true;
}

function runCheck(task: ShootoutTask, repo: string): boolean {
  const [cmd, ...args] = task.check;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT; // a check run from inside a node:test process must run for real
  return spawnSync(cmd!, args, { cwd: repo, env, timeout: 60_000, stdio: "ignore" }).status === 0;
}

async function isolatedHome(endpoint: ShootoutEndpoint): Promise<{ home: string; env: NodeJS.ProcessEnv }> {
  const home = await mkdtemp(join(tmpdir(), "orvlet-shootout-home-"));
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  const personal = join(home, ".orvlet", "v2", "provider_config.json");
  await writeFile(personal, JSON.stringify({
    schemaVersion: 1,
    config: {
      providerConfigRules: { providerRules: [{ providerId: "shootout", templateId: "local-openai-compatible", providerName: endpoint.name, enabled: true, config: {
        group: "standard-personal", access: { type: "api-key" }, api: { type: "openai-chat-completions", baseUrl: endpoint.baseUrl }, personalModelIds: [endpoint.model] } }] },
      modelConfigRules: { providerModelRules: [{ providerId: "shootout", modelId: endpoint.model, config: { properties: { contextWindow: endpoint.contextWindow } } }], manualProviderModelRules: [] },
      defaultModelSelection: { providerId: "shootout", modelId: endpoint.model },
    },
  }));
  const builtin = process.env.ORVLET_BUILTIN_PROVIDER_CONFIG_FILE;
  return { home, env: {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: process.env.TMPDIR,
    ORVLET_DATA_BASE_DIR: home, ORVLET_STORAGE_DIR: join(home, ".orvlet"), ORVLET_SESSION_DB_PATH: join(home, ".orvlet", "sessions.db"),
    ...(builtin ? { ORVLET_BUILTIN_PROVIDER_CONFIG_FILE: builtin } : {}),
    ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: personal, ORVLET_MCP_BRIDGE_FILE: join(home, "no-bridge", "bridge.json"),
    ORVLET_ENV: "test", ORVLET_TEST_KEYCHAIN_DIR: join(home, "test-keychain"), NO_COLOR: "1",
  } };
}

function execAgent(env: NodeJS.ProcessEnv, repo: string, prompt: string, timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [process.argv[1]!, "exec", "--cwd", repo, "--json", "--mode", "edit", prompt], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stderr.on("data", (c: Buffer) => (stderr = (stderr + c.toString("utf8")).slice(-600)));
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("exit", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

export function summarizeEvents(stdout: string): { toolCalls: number; failedToolCalls: number; tokens: number } {
  const calls = new Set<string>();
  let failed = 0;
  let tokens = 0;
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    let event: { type?: string; payload?: Record<string, unknown> };
    try { event = JSON.parse(line); } catch { continue; }
    const p = event.payload ?? {};
    if (event.type === "tool.updated") {
      if (typeof p.toolName === "string" && typeof p.toolCallId === "string") calls.add(p.toolCallId);
      if (p.kind === "batch" && typeof p.errorCount === "number") failed += p.errorCount;
    }
    if (event.type === "turn.completed") {
      const usage = p.usage as { totalTokens?: number } | undefined;
      tokens += usage?.totalTokens ?? (typeof p.tokenCount === "number" ? p.tokenCount : 0);
    }
  }
  return { toolCalls: calls.size, failedToolCalls: failed, tokens };
}

export async function runShootout(options: { endpoints: ShootoutEndpoint[]; repo?: string; taskIds?: string[]; timeoutSeconds?: number }): Promise<{ format: string; version: 1; repo: string; models: ShootoutModelReport[] }> {
  const tasks = SHOOTOUT_TASKS.filter((t) => !options.taskIds?.length || options.taskIds.includes(t.id));
  if (tasks.length === 0) throw new Error(`No such task. Use ${SHOOTOUT_TASKS.map((t) => t.id).join(", ")}.`);
  const template = await mkdtemp(join(tmpdir(), "orvlet-shootout-repo-"));
  if (options.repo) await cp(options.repo, template, { recursive: true, filter: (src) => !/(^|\/)(\.git|node_modules)(\/|$)/u.test(src) });
  else await writeRepo(template, FIXTURE_FILES);
  const models: ShootoutModelReport[] = [];
  try {
    for (const endpoint of options.endpoints) {
      const key = process.env[`ORVLET_SHOOTOUT_KEY_${endpoint.name.toUpperCase().replace(/[^A-Z0-9]/gu, "_")}`];
      const forwarder = key ? await keyForwarder(endpoint.baseUrl, key) : undefined;
      const { home, env } = await isolatedHome(forwarder ? { ...endpoint, baseUrl: forwarder.url } : endpoint);
      const results: ShootoutTaskResult[] = [];
      try {
        for (const task of tasks) {
          const repo = await mkdtemp(join(tmpdir(), `orvlet-shootout-${task.id}-`));
          await cp(template, repo, { recursive: true });
          const started = Date.now();
          const run = await execAgent(env, repo, task.prompt, (options.timeoutSeconds ?? 900) * 1000);
          if (task.hiddenFiles) await writeRepo(repo, task.hiddenFiles);
          const passed = runCheck(task, repo) && (await extraOk(task, repo));
          const seconds = Number(((Date.now() - started) / 1000).toFixed(1));
          const summary = summarizeEvents(run.stdout);
          results.push({ task: task.id, passed, seconds, secondsToPass: passed ? seconds : null, toolCalls: summary.toolCalls, failedToolCalls: summary.failedToolCalls, failedAttempts: summary.failedToolCalls + (passed ? 0 : 1), tokens: summary.tokens, exitCode: run.code, ...(run.code === 0 ? {} : { note: `the agent run ended with exit ${run.code}: ${run.stderr.trim().split("\n").slice(-2).join(" ").slice(0, 300)}` }) });
          await rm(repo, { recursive: true, force: true });
        }
      } finally {
        forwarder?.server.close();
        await rm(home, { recursive: true, force: true });
      }
      models.push({ endpoint: endpoint.name, model: endpoint.model, engine: endpoint.engine, ...(endpoint.quant ? { quant: endpoint.quant } : {}), tasks: results, passed: results.filter((r) => r.passed).length, totalSeconds: Number(results.reduce((a, r) => a + r.seconds, 0).toFixed(1)), totalToolCalls: results.reduce((a, r) => a + r.toolCalls, 0), totalTokens: results.reduce((a, r) => a + r.tokens, 0) });
    }
  } finally {
    await rm(template, { recursive: true, force: true });
  }
  return { format: "orvlet.coding-shootout", version: 1, repo: options.repo ?? "built-in", models };
}

export function formatShootoutTable(report: Awaited<ReturnType<typeof runShootout>>): string {
  const lines = ["| Model | Task | Passed | Seconds to pass | Tool calls | Failed attempts | Tokens |", "| --- | --- | --- | --- | --- | --- | --- |"];
  for (const m of report.models) for (const t of m.tasks) lines.push(`| ${m.endpoint} | ${t.task} | ${t.passed ? "yes" : "no"} | ${t.secondsToPass ?? "-"} | ${t.toolCalls} | ${t.failedAttempts} | ${t.tokens} |`);
  lines.push("", ...report.models.map((m) => `${m.endpoint}: ${m.passed}/${m.tasks.length} passed, ${m.totalSeconds}s, ${m.totalToolCalls} tool calls, ${m.totalTokens} tokens`));
  return lines.join("\n");
}
