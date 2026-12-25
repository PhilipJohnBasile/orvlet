// Test support for `orvlet serve`, `orvlet agent run` and runners (specs/headless-server.md): an
// isolated HOME with one keyless provider pointing at a scripted model on 127.0.0.1, and helpers to
// run the built CLI bundle in it. Shells started by the agent use scratch HOME, ZDOTDIR and HISTFILE.
import type { TestContext } from "node:test";
import { startFakeModel as openFakeModel, type ModelStep } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
export const CLI_BUNDLE = join(REPO_ROOT, "apps", "orvlet-cli", "packages", "cli", "dist", "orvlet.cjs");
export const cliBundleAvailable = existsSync(CLI_BUNDLE);

export { startFakeModel, type FakeModel, type ModelStep } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

/** Register cleanup before any subsequent startup operation can fail. */
export async function startTestModel(t: Pick<TestContext, "after">, script: ModelStep[]) {
  const model = await openFakeModel(script);
  t.after(() => model.close());
  return model;
}

export interface TestHome {
  home: string;
  workspace: string;
  env: NodeJS.ProcessEnv;
  cleanup(): Promise<void>;
}

export function providerConfig(modelPort: number, host = "127.0.0.1") {
  return {
    schemaVersion: 1,
    config: {
      providerConfigRules: {
        providerRules: [
          {
            providerId: "fixture",
            templateId: "local-openai-compatible",
            providerName: "Fixture",
            enabled: true,
            config: {
              group: "standard-personal",
              access: { type: "api-key" },
              api: { type: "openai-chat-completions", baseUrl: `http://${host}:${modelPort}/v1` },
              personalModelIds: ["fixture-model"],
            },
          },
        ],
      },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
      defaultModelSelection: { providerId: "fixture", modelId: "fixture-model" },
    },
  };
}

/** The environment of an Orvlet process whose every path lives in `home`. */
export function isolatedEnv(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: home,
    USERPROFILE: home,
    ZDOTDIR: home,
    HISTFILE: join(home, ".shell_history"),
    TMPDIR: process.env.TMPDIR,
    LANG: "en_US.UTF-8",
    NO_PROXY: "127.0.0.1,localhost",
    ORVLET_DATA_BASE_DIR: home,
    ORVLET_STORAGE_DIR: join(home, ".orvlet"),
    ORVLET_SESSION_DB_PATH: join(home, ".orvlet", "sessions.db"),
    ORVLET_BUILTIN_PROVIDER_CONFIG_FILE: join(REPO_ROOT, "config", "provider", "orvlet-builtin.json"),
    ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: join(home, ".orvlet", "v2", "provider_config.json"),
  };
}

export async function createTestHome(modelPort: number, prefix = "orvlet-serve-"): Promise<TestHome> {
  const home = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  const workspace = join(home, "project");
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(join(home, ".orvlet", "v2", "provider_config.json"), JSON.stringify(providerConfig(modelPort)));
  return {
    home,
    workspace,
    env: isolatedEnv(home),
    cleanup: () => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  };
}

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs the CLI bundle to completion. */
export function runCli(args: string[], options: { env: NodeJS.ProcessEnv; cwd?: string; input?: string; timeoutMs?: number }): Promise<CliResult> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [CLI_BUNDLE, ...args], { env: options.env, cwd: options.cwd, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`orvlet ${args.join(" ")} timed out.\n${stdout}\n${stderr}`));
    }, options.timeoutMs ?? 120_000);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolveRun({ code, stdout, stderr });
    });
    child.stdin.end(options.input ?? "");
  });
}

export interface RunningServe {
  url: string;
  port: number;
  child: ChildProcess;
  output(): string;
  stop(): Promise<number | null>;
}

export async function startServe(args: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<RunningServe> {
  const child = spawn(process.execPath, [CLI_BUNDLE, "serve", "--port", "0", ...args], { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout!.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  child.stderr!.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  const started = Date.now();
  try {
    while (!/listening on (http:\/\/\S+) /u.test(output)) {
      if (child.exitCode !== null || child.signalCode !== null || Date.now() - started > 60_000) throw new Error(`orvlet serve did not start:\n${output}`);
      await new Promise((done) => setTimeout(done, 50));
    }
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((done) => child.once("exit", () => done()));
      child.kill("SIGKILL");
      await exited;
    }
    throw error;
  }
  const url = /listening on (http:\/\/\S+) /u.exec(output)![1]!;
  return {
    url,
    port: Number(new URL(url).port),
    child,
    output: () => output,
    stop: async () => {
      if (child.exitCode !== null) return child.exitCode;
      const exited = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
      child.kill("SIGTERM");
      return exited;
    },
  };
}

export async function ownerToken(home: string): Promise<string> {
  return (await readFile(join(home, ".orvlet", "cli", "serve", "owner.token"), "utf8")).trim();
}

export interface HttpResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: any;
}

/** A raw HTTP request (custom Host and Origin headers are allowed here, unlike fetch). */
export function rawRequest(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<HttpResult> {
  return new Promise((resolveRequest, reject) => {
    const target = new URL(url);
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
    const req = httpRequest(
      {
        host: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: options.method ?? "GET",
        headers: { ...(payload ? { "content-type": "application/json" } : {}), ...options.headers },
      },
      (response) => {
        let text = "";
        response.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
        response.on("end", () => {
          let body: unknown = text;
          try {
            body = JSON.parse(text);
          } catch {
            // Not JSON (the dashboard).
          }
          resolveRequest({ status: response.statusCode ?? 0, headers: response.headers, body });
        });
      },
    );
    req.once("error", reject);
    req.end(payload);
  });
}

/** A JSON API call with a bearer token (and a run grant when given). */
export async function api(
  serve: RunningServe,
  token: string,
  method: string,
  path: string,
  body?: unknown,
  grant?: string,
): Promise<HttpResult> {
  return rawRequest(`${serve.url}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(grant ? { "x-orvlet-run-grant": grant } : {}) },
    ...(body === undefined ? {} : { body }),
  });
}

export async function waitFor<T>(probe: () => Promise<T | undefined> | T | undefined, timeoutMs = 60_000, label = "condition"): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await probe();
    if (value !== undefined && value !== null && value !== false) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}.`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

/** Events of a run (polling the JSON route). */
export async function runEvents(serve: RunningServe, token: string, runId: string): Promise<Array<{ seq: number; type: string; data: any }>> {
  const response = await api(serve, token, "GET", `/v1/runs/${runId}/events`);
  return response.body.events ?? [];
}
