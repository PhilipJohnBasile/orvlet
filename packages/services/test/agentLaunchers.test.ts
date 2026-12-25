// Run with: pnpm exec tsx --test packages/services/test/agentLaunchers.test.ts
// Agent launchers (specs/agent-launchers.md): the catalog and launch commands, the configuration
// writers, and the Host service with a temporary HOME, fake agents on PATH and a fake model server
// on 127.0.0.1 (no network, no real agent is run).
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { parse as parseToml } from "smol-toml";
import {
  AGENT_LAUNCHER_PLACEHOLDER_KEY,
  AGENT_LAUNCHER_TARGETS,
  agentLauncherProtocolError,
  agentLauncherRequestSchema,
  buildAgentLauncherCommand,
  getAgentLauncherTarget,
  normalizeAgentLauncherEndpoint,
  type AgentLauncherRequest,
} from "@orvlet/shared/agent-launchers";
import { isLocalNetworkProviderBaseUrl } from "@orvlet/provider";
import {
  CODEX_BLOCK_BEGIN,
  renderCodexConfig,
  renderGooseProvider,
  renderHermesConfig,
  renderOpenCodeConfig,
  renderPiModels,
} from "../src/agent-launchers/agentLauncherConfigWriters.js";
import { agentLauncherSetupPath, hasMatchingSetup } from "../src/agent-launchers/agentLauncherFiles.js";
import { createAgentLauncherService } from "../src/agent-launchers/agentLauncherService.js";

const isLocal = (url: string) => isLocalNetworkProviderBaseUrl(url);
const local = normalizeAgentLauncherEndpoint({ baseUrl: "http://127.0.0.1:11434/v1/", protocol: "openai-chat" }, isLocal);

function target(id: string) {
  const found = getAgentLauncherTarget(id);
  assert.ok(found);
  return found;
}

test("endpoints: only this Mac or the local network, no credentials or query", () => {
  assert.equal(local.base, "http://127.0.0.1:11434/v1");
  assert.equal(local.origin, "http://127.0.0.1:11434");
  assert.equal(local.path, "/v1");
  for (const baseUrl of ["http://192.168.1.20:8080/v1", "http://studio.local:1234/v1", "http://100.64.1.2:8000/v1", "http://localhost:1234"]) {
    assert.doesNotThrow(() => normalizeAgentLauncherEndpoint({ baseUrl, protocol: "openai-chat" }, isLocal), baseUrl);
  }
  assert.throws(
    () => normalizeAgentLauncherEndpoint({ baseUrl: "https://api.openai.com/v1", protocol: "openai-chat" }, isLocal),
    /only use a model on this Mac or the local network/,
  );
  assert.throws(() => normalizeAgentLauncherEndpoint({ baseUrl: "http://u:p@127.0.0.1:1/v1", protocol: "openai-chat" }, isLocal), /user name/);
  assert.throws(() => normalizeAgentLauncherEndpoint({ baseUrl: "http://127.0.0.1:1/v1?x=1", protocol: "openai-chat" }, isLocal), /query/);
  assert.throws(() => normalizeAgentLauncherEndpoint({ baseUrl: "file:///tmp/x", protocol: "openai-chat" }, isLocal), /http or https/);
});

test("protocol gating", () => {
  assert.match(agentLauncherProtocolError(target("codex"), "openai-chat") ?? "", /Codex needs an OpenAI Responses endpoint/);
  assert.match(agentLauncherProtocolError(target("claude-code"), "openai-chat") ?? "", /Anthropic Messages/);
  assert.equal(agentLauncherProtocolError(target("pi"), "anthropic-messages"), null);
  assert.equal(AGENT_LAUNCHER_TARGETS.length, 8);
});

test("launch commands per target", () => {
  const anthropic = normalizeAgentLauncherEndpoint({ baseUrl: "http://127.0.0.1:11434/v1", protocol: "anthropic-messages" }, isLocal);
  const claude = buildAgentLauncherCommand({ target: target("claude-code"), endpoint: anthropic, model: "qwen3", mode: "launch" });
  assert.deepEqual(claude.args, ["--model", "qwen3", "--settings", '{"modelPicker":{"options":[{"model":"qwen3","behavesAs":"claude-haiku-4-5"}]}}']);
  assert.equal(claude.env.MAX_THINKING_TOKENS, "0");
  assert.equal(claude.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:11434");
  assert.equal(claude.env.ANTHROPIC_AUTH_TOKEN, AGENT_LAUNCHER_PLACEHOLDER_KEY);
  assert.equal(claude.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
  // Row 3376: local auto mode and no attribution header.
  assert.equal(claude.env.CLAUDE_CODE_AUTO_MODE_SERVER, "0");
  assert.equal(claude.env.CLAUDE_CODE_ATTRIBUTION_HEADER, "0");

  const responses = normalizeAgentLauncherEndpoint({ baseUrl: "http://127.0.0.1:1234/v1", protocol: "openai-responses" }, isLocal);
  const codex = buildAgentLauncherCommand({ target: target("codex"), endpoint: responses, model: "m", mode: "check" });
  assert.equal(codex.args[0], "exec");
  assert.ok(codex.args.includes('model_provider="orvlet-local"'));
  assert.ok(codex.args.some((arg) => arg.startsWith("model_providers.orvlet-local=") && arg.includes('base_url="http://127.0.0.1:1234/v1"')));
  // Codex's hosted web search, sub-agent namespace tools and reasoning summaries are off (row 470).
  for (const setting of ['web_search="disabled"', "features.multi_agent=false", 'model_reasoning_summary="none"']) {
    assert.equal(codex.args[codex.args.indexOf(setting) - 1], "-c", setting);
  }
  assert.ok(!codex.args.includes("model_supports_reasoning_summaries=false"));

  const opencode = buildAgentLauncherCommand({ target: target("opencode"), endpoint: local, model: "qwen3:8b", mode: "launch" });
  assert.deepEqual(opencode.args, ["--model", "orvlet-local/qwen3:8b"]);
  // Check's private server (--standalone) never contends for the user's OpenCode service port.
  const opencodeCheck = buildAgentLauncherCommand({ target: target("opencode"), endpoint: local, model: "qwen3:8b", mode: "check", prompt: "ping" });
  assert.deepEqual(opencodeCheck.args, ["run", "--standalone", "--model", "orvlet-local/qwen3:8b", "ping"]);
  const content = JSON.parse(opencode.env.OPENCODE_CONFIG_CONTENT ?? "{}");
  assert.equal(content.provider["orvlet-local"].options.baseURL, "http://127.0.0.1:11434/v1");

  const goose = buildAgentLauncherCommand({ target: target("goose"), endpoint: local, model: "m", mode: "launch" });
  assert.equal(goose.env.OPENAI_HOST, "http://127.0.0.1:11434");
  assert.equal(goose.env.OPENAI_BASE_PATH, "v1/chat/completions");
  const webui = buildAgentLauncherCommand({ target: target("open-webui"), endpoint: local, model: "m", mode: "launch" });
  assert.deepEqual(webui.args, ["serve", "--host", "127.0.0.1", "--port", "8080"]);
  const aider = buildAgentLauncherCommand({ target: target("aider"), endpoint: local, model: "m", mode: "launch" });
  assert.equal(aider.env.OPENAI_API_BASE, "http://127.0.0.1:11434/v1");
  assert.ok(aider.args.includes("--analytics-disable"));
  // No launch adds a flag that loosens the agent's own approvals.
  for (const entry of AGENT_LAUNCHER_TARGETS) {
    const protocol = entry.protocols[0]!;
    const endpoint = normalizeAgentLauncherEndpoint({ baseUrl: "http://127.0.0.1:1/v1", protocol }, isLocal);
    const argv = buildAgentLauncherCommand({ target: entry, endpoint, model: "m", mode: "launch" }).args.join(" ");
    assert.doesNotMatch(argv, /dangerously|yolo|bypass|full-auto|skip-permissions/i, entry.id);
  }
});

test("Codex writer: appends a marked block, replaces it, keeps the rest byte for byte, refuses conflicts", () => {
  const original = '# my settings\nmodel = "gpt-5"\n\n[mcp_servers.x]\ncommand = "x"\n';
  const first = renderCodexConfig(original, local, "qwen3", "config.toml");
  assert.ok(first.startsWith(original));
  const parsed = parseToml(first) as Record<string, any>;
  assert.equal(parsed.model, "gpt-5");
  assert.equal(parsed.model_providers["orvlet-local"].base_url, "http://127.0.0.1:11434/v1");
  assert.equal(parsed.model_providers["orvlet-local"].wire_api, "responses");
  assert.equal(parsed.profiles["orvlet-local"].model, "qwen3");
  const second = renderCodexConfig(first, local, "other", "config.toml");
  assert.equal(second.split(CODEX_BLOCK_BEGIN).length, 2);
  assert.ok(second.startsWith(original));
  assert.equal((parseToml(second) as any).profiles["orvlet-local"].model, "other");
  assert.throws(() => renderCodexConfig('[profiles.orvlet-local]\nmodel = "x"\n', local, "m", "config.toml"), /already defines orvlet-local/);
  assert.throws(() => renderCodexConfig("model = = 1", local, "m", "config.toml"), /not valid TOML/);
  assert.equal((parseToml(renderCodexConfig(null, local, "m", "c")) as any).profiles["orvlet-local"].model_provider, "orvlet-local");
});

test("JSON writers keep unknown keys and refuse JSONC", () => {
  const existing = JSON.stringify({ model: "anthropic/x", provider: { other: { name: "Other" } }, theme: "dark" });
  const next = JSON.parse(renderOpenCodeConfig(existing, local, "qwen3", "opencode.json"));
  assert.equal(next.model, "anthropic/x");
  assert.equal(next.theme, "dark");
  assert.equal(next.provider.other.name, "Other");
  assert.equal(next.provider["orvlet-local"].models.qwen3.name, "qwen3");
  assert.throws(() => renderOpenCodeConfig('{ // comment\n "a": 1 }', local, "m", "opencode.json"), /not plain JSON/);
  const fresh = JSON.parse(renderOpenCodeConfig(null, local, "m", "opencode.json"));
  assert.equal(fresh.$schema, "https://opencode.ai/config.json");

  const pi = JSON.parse(renderPiModels(JSON.stringify({ providers: { ollama: { baseUrl: "x" } } }), local, "qwen3", "models.json"));
  assert.equal(pi.providers.ollama.baseUrl, "x");
  assert.deepEqual(pi.providers["orvlet-local"], {
    baseUrl: "http://127.0.0.1:11434/v1",
    api: "openai-completions",
    apiKey: AGENT_LAUNCHER_PLACEHOLDER_KEY,
    models: [{ id: "qwen3" }],
  });
  assert.throws(() => renderPiModels("[1]", local, "m", "models.json"), /not plain JSON/);
});

test("Goose writer writes its own provider file and refuses to take over another", () => {
  const fresh = JSON.parse(renderGooseProvider(null, local, "qwen3", "orvlet-local.json"));
  assert.deepEqual(fresh, {
    name: "orvlet-local",
    engine: "openai",
    display_name: "Local model (Orvlet)",
    description: "Local model set up by Orvlet",
    api_key_env: "",
    base_url: "http://127.0.0.1:11434/v1/chat/completions",
    models: [{ name: "qwen3" }],
    supports_streaming: true,
    requires_auth: false,
  });

  const limited = JSON.parse(renderGooseProvider(null, local, "m", "g", undefined, { context: 262144, output: 65536 }));
  assert.equal(limited.models[0].context_limit, 262144);
  const keyed = JSON.parse(renderGooseProvider(null, local, "m", "g", "test-key-123"));
  assert.equal(keyed.headers.Authorization, ["Bearer", "test-key-123"].join(" "));
  assert.equal(keyed.requires_auth, false);

  // Unknown extra fields survive; Orvlet's fields are replaced on the next Set up.
  const earlier = JSON.stringify({ name: "orvlet-local", base_url: "http://old", toolshim: true, models: [{ name: "old" }] });
  const next = JSON.parse(renderGooseProvider(earlier, local, "qwen3", "orvlet-local.json"));
  assert.equal(next.toolshim, true);
  assert.equal(next.base_url, "http://127.0.0.1:11434/v1/chat/completions");
  assert.deepEqual(next.models, [{ name: "qwen3" }]);

  assert.throws(() => renderGooseProvider('{"name": "someone-else"}', local, "m", "orvlet-local.json"), /describes a different Goose provider/);
  assert.throws(() => renderGooseProvider("{ // comment\n}", local, "m", "orvlet-local.json"), /not plain JSON/);

  // Path resolution follows Goose's own config dir rules.
  assert.equal(agentLauncherSetupPath("goose-json", { HOME: "/h" }), join("/h", ".config", "goose", "custom_providers", "orvlet-local.json"));
  assert.equal(agentLauncherSetupPath("goose-json", { HOME: "/h", XDG_CONFIG_HOME: "/xdg" }), join("/xdg", "goose", "custom_providers", "orvlet-local.json"));
  assert.equal(agentLauncherSetupPath("goose-json", { HOME: "/h", GOOSE_PATH_ROOT: "/root" }), join("/root", "config", "custom_providers", "orvlet-local.json"));
  assert.equal(agentLauncherSetupPath("goose-json", { HOME: "/h", GOOSE_PATH_ROOT: "relative" }), join("/h", ".config", "goose", "custom_providers", "orvlet-local.json"));

  assert.equal(hasMatchingSetup("goose-json", renderGooseProvider(null, local, "qwen3", "g"), local, "qwen3"), true);
  assert.equal(hasMatchingSetup("goose-json", renderGooseProvider(null, local, "qwen3", "g"), local, "other"), false);
  assert.equal(hasMatchingSetup("goose-json", '{"name":"other"}', local, "qwen3"), false);
});

test("Hermes writer keeps comments and other keys", () => {
  const existing = "# Hermes config\nmodel:\n  default: \"x\" # keep me\n  provider: \"auto\"\nproviders:\n  mine:\n    base_url: \"http://a\"\n";
  const next = renderHermesConfig(existing, local, "config.yaml");
  assert.match(next, /# Hermes config/);
  assert.match(next, /# keep me/);
  assert.match(next, /mine:/);
  assert.match(next, /orvlet-local:\n\s+base_url: "http:\/\/127\.0\.0\.1:11434\/v1"/);
  assert.throws(() => renderHermesConfig("- a\n- b\n", local, "config.yaml"), /not a YAML map/);
});

// Probes from the independent review of P13b (scratch-ledger/verify-p13b/launch.probe.test.mts).
test("writers keep everything else byte for byte, or refuse", () => {
  const yaml = "# my hermes config\nmodel:\n  default: gpt  # inline comment\nproviders:\n  mine: {base_url: 'https://x'}\nlist: [a, b]\nanchor: &a {k: 1}\nref: *a\nlong: >-\n  folded\n  text\n";
  const next = renderHermesConfig(yaml, local, "config.yaml");
  assert.equal(next, yaml.replace("providers:\n", `providers:\n  orvlet-local:\n    base_url: "http://127.0.0.1:11434/v1"\n`));
  // Set up again replaces only the base_url line; a file without providers gets a block at the end.
  const other = normalizeAgentLauncherEndpoint({ baseUrl: "http://127.0.0.1:9/v1", protocol: "openai-chat" }, isLocal);
  assert.equal(renderHermesConfig(next, other, "c"), next.replace("http://127.0.0.1:11434/v1", "http://127.0.0.1:9/v1"));
  assert.equal(renderHermesConfig("# only a comment\nmodel: {default: x}\n", local, "c"), `# only a comment\nmodel: {default: x}\nproviders:\n  orvlet-local:\n    base_url: "http://127.0.0.1:11434/v1"\n`);
  assert.equal(renderHermesConfig("a: 1\r\n", local, "c"), `a: 1\r\nproviders:\r\n  orvlet-local:\r\n    base_url: "http://127.0.0.1:11434/v1"\r\n`);
  assert.throws(() => renderPiModels('{"providers":{},"n":12345678901234567890}', local, "m", "models.json"), /12345678901234567890.*by hand/);
  assert.throws(() => renderOpenCodeConfig('{"version": 1.0}', local, "m", "opencode.json"), /1\.0/);
  assert.doesNotThrow(() => renderOpenCodeConfig('{"s": "1.0 and 12345678901234567890", "n": -2.5e-7}', local, "m", "o"));
});

test("a model id that looks like an option is refused", () => {
  assert.equal(agentLauncherRequestSchema.safeParse({ targetId: "claude-code", endpoint: { baseUrl: "http://127.0.0.1:1/v1", protocol: "anthropic-messages" }, model: "--dangerously-skip-permissions" }).success, false);
  assert.equal(agentLauncherRequestSchema.safeParse({ targetId: "opencode", endpoint: { baseUrl: "http://127.0.0.1:1/v1", protocol: "openai-chat" }, model: "qwen3:8b" }).success, true);
});

// ── Host service ─────────────────────────────────────────────────────────────

interface Fixture {
  home: string;
  bin: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

async function fixture(t: test.TestContext): Promise<Fixture> {
  const home = await mkdtemp(join(tmpdir(), "orvlet-agent-launchers-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  const cwd = join(home, "project");
  await mkdir(bin, { recursive: true });
  await mkdir(cwd, { recursive: true });
  return { home, bin, cwd, env: { HOME: home, PATH: bin } };
}

async function fakeAgent(bin: string, name: string, body: string): Promise<void> {
  const path = join(bin, name);
  await writeFile(path, `#!${process.execPath}\n${body}\n`);
  await chmod(path, 0o755);
}

// Each fake reads the configuration Orvlet produced (flags, environment or its own file), calls the
// model server the way the real agent would, and prints the answer.
const FAKE_HELPERS = `
const post = async (url, body) => { const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return r.json(); };
const prompt = process.argv[process.argv.length - 1];
`;

async function installFakes(bin: string): Promise<void> {
  await fakeAgent(
    bin,
    "opencode",
    `${FAKE_HELPERS}
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
const [provider, model] = process.argv[process.argv.indexOf("--model") + 1].split(/\\/(.*)/s);
const base = config.provider[provider].options.baseURL;
post(base + "/chat/completions", { model, messages: [{ role: "user", content: prompt }] }).then((j) => console.log(j.choices[0].message.content));`,
  );
  await fakeAgent(
    bin,
    "codex",
    `${FAKE_HELPERS}
const args = process.argv.slice(2);
const provider = args.find((a) => a.startsWith("model_providers.orvlet-local="));
const base = /base_url="([^"]+)"/.exec(provider)[1];
const model = JSON.parse(args.find((a) => a.startsWith("model=")).slice(6));
post(base + "/responses", { model, input: prompt }).then((j) => console.log(j.output_text));`,
  );
  await fakeAgent(
    bin,
    "pi",
    `${FAKE_HELPERS}
const fs = require("node:fs"); const path = require("node:path");
const models = JSON.parse(fs.readFileSync(path.join(process.env.PI_CODING_AGENT_DIR, "models.json"), "utf8"));
const p = models.providers[process.argv[process.argv.indexOf("--provider") + 1]];
const model = process.argv[process.argv.indexOf("--model") + 1];
post(p.baseUrl + "/chat/completions", { model, messages: [{ role: "user", content: prompt }] }).then((j) => console.log(j.choices[0].message.content));`,
  );
  await fakeAgent(
    bin,
    "claude",
    `${FAKE_HELPERS}
const model = process.argv[process.argv.indexOf("--model") + 1];
const prompt2 = process.argv[process.argv.indexOf("-p") + 1];
post(process.env.ANTHROPIC_BASE_URL + "/v1/messages", { model, max_tokens: 16, messages: [{ role: "user", content: prompt2 }] }).then((j) => console.log(j.content[0].text));`,
  );
  await fakeAgent(bin, "aider", "process.exit(3);");
}

async function modelServer(t: test.TestContext): Promise<string> {
  const seen: string[] = [];
  const server: Server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const parsed = JSON.parse(body || "{}") as { model?: string };
      seen.push(`${request.url} ${parsed.model}`);
      const responseToken = /ORVLET_CHECK_[0-9a-f]{32}/.exec(JSON.stringify(parsed))?.[0];
      const text = parsed.model === "good-model" ? responseToken ?? "I cannot." : "I cannot.";
      response.setHeader("content-type", "application/json");
      if (request.url === "/v1/chat/completions") response.end(JSON.stringify({ choices: [{ message: { content: text } }] }));
      else if (request.url === "/v1/responses") response.end(JSON.stringify({ output_text: text }));
      else if (request.url === "/v1/messages") response.end(JSON.stringify({ content: [{ type: "text", text }] }));
      else {
        response.statusCode = 404;
        response.end("{}");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}/v1`;
}

function request(targetId: AgentLauncherRequest["targetId"], baseUrl: string, model: string, protocol: AgentLauncherRequest["endpoint"]["protocol"] = "openai-chat"): AgentLauncherRequest {
  return { targetId, endpoint: { baseUrl, protocol }, model };
}

test("list detects agents on PATH without running them", async (t) => {
  const f = await fixture(t);
  await fakeAgent(f.bin, "opencode", "throw new Error('must not run');");
  const service = createAgentLauncherService({ env: () => f.env, stateDir: join(f.home, "state") });
  const result = await service.list();
  const opencode = result.targets.find((entry) => entry.id === "opencode");
  assert.equal(opencode?.installed, true);
  assert.equal(opencode?.path, join(f.bin, "opencode"));
  assert.equal(opencode?.setupPath, join(f.home, ".config", "opencode", "opencode.json"));
  assert.equal(result.targets.find((entry) => entry.id === "codex")?.installed, false);
  assert.deepEqual(result.checks, []);
});

test("prepareLaunch: refusals, a launch taken once, expiry", async (t) => {
  const f = await fixture(t);
  await installFakes(f.bin);
  let id = 0;
  const service = createAgentLauncherService({
    env: () => ({ ...f.env, ORVLET_SECRET: "x", OPENAI_API_KEY: "sk-real" }),
    stateDir: join(f.home, "state"),
    createId: () => `launch-${++id}`,
    launchTtlMs: 50,
  });
  await assert.rejects(service.prepareLaunch({ request: request("goose", "http://127.0.0.1:1/v1", "m"), cwd: f.cwd }), /Goose is not installed/);
  await assert.rejects(service.prepareLaunch({ request: request("opencode", "https://example.com/v1", "m"), cwd: f.cwd }), /local network/);
  await assert.rejects(service.prepareLaunch({ request: request("codex", "http://127.0.0.1:1/v1", "m"), cwd: f.cwd }), /Codex needs an OpenAI Responses endpoint/);
  // Pi and OpenCode launch from Orvlet-owned folders (row 2276), so they need no Set up in the user's own folders.
  const piService = createAgentLauncherService({ env: () => f.env, stateDir: join(f.home, "state") });
  t.after(() => piService.disposeAll());
  t.after(() => service.disposeAll());
  const piLaunch = await piService.prepareLaunch({ request: request("pi", "http://127.0.0.1:1/v1", "m"), cwd: f.cwd });
  assert.match(piLaunch.env.PI_CODING_AGENT_DIR ?? "", /harnesses\/pi\/config$/);
  await assert.rejects(service.prepareLaunch({ request: request("opencode", "http://127.0.0.1:1/v1", "m"), cwd: join(f.cwd, "missing") }), /does not exist/);
  await assert.rejects(
    service.prepareLaunch({ request: request("opencode", "http://127.0.0.1:1/v1", "m"), cwd: f.cwd, workspaceIdentity: "remote:ssh:host:/x" }),
    /needs a local project/,
  );

  const prepared = await service.prepareLaunch({ request: request("opencode", "http://127.0.0.1:1/v1", "qwen3"), cwd: f.cwd });
  assert.equal(prepared.launchId, "launch-1");
  assert.equal(prepared.title, "OpenCode · qwen3");
  assert.match(prepared.commandLine, /opencode --model orvlet-local\/qwen3$/);
  const launch = service.takeLaunch("launch-1");
  assert.ok(launch);
  assert.equal(launch.file, join(f.bin, "opencode"));
  assert.equal(launch.cwd, f.cwd);
  assert.equal(launch.env.ORVLET_SECRET, undefined);
  assert.equal(launch.env.OPENAI_API_KEY, undefined);
  assert.equal(launch.env.TERM, "xterm-256color");
  assert.ok(launch.env.OPENCODE_CONFIG_CONTENT);
  assert.equal(service.takeLaunch("launch-1"), null, "taken once");

  await service.prepareLaunch({ request: request("opencode", "http://127.0.0.1:1/v1", "qwen3"), cwd: f.cwd });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(service.takeLaunch("launch-2"), null, "expired");
});

test("Set up: preview, apply with backup, changed-since-preview, restore, restore anyway", async (t) => {
  const f = await fixture(t);
  await installFakes(f.bin);
  let clock = 1_000;
  const service = createAgentLauncherService({ env: () => f.env, stateDir: join(f.home, "state"), now: () => ++clock });
  t.after(() => service.disposeAll());
  const configPath = join(f.home, ".config", "opencode", "opencode.json");
  const original = `${JSON.stringify({ theme: "dark" }, null, 2)}\n`;
  await mkdir(dirname(configPath), { recursive: true });
  await writeFile(configPath, original, { mode: 0o644 });

  const req = request("opencode", "http://127.0.0.1:1/v1", "qwen3");
  const preview = await service.previewSetup({ request: req });
  assert.equal(preview.path, configPath);
  assert.equal(preview.exists, true);
  assert.ok(preview.diff.some((line) => line.kind === "added" && line.text.includes("orvlet-local")));
  assert.equal(await readFile(configPath, "utf8"), original, "preview writes nothing");

  await writeFile(configPath, `${JSON.stringify({ theme: "light" }, null, 2)}\n`, { mode: 0o644 });
  await assert.rejects(service.applySetup({ request: req, beforeSha256: preview.beforeSha256 }), /changed since the preview/);
  await writeFile(configPath, original, { mode: 0o644 });

  const record = await service.applySetup({ request: req, beforeSha256: preview.beforeSha256 });
  const written = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(written.theme, "dark");
  assert.equal(written.provider["orvlet-local"].options.baseURL, "http://127.0.0.1:1/v1");
  assert.equal((await stat(configPath)).mode & 0o777, 0o644, "mode kept");
  assert.ok(record.backupPath);
  assert.equal(await readFile(record.backupPath, "utf8"), original);
  assert.equal((await stat(record.backupPath)).mode & 0o777, 0o600);
  const listed = await service.list();
  assert.equal(listed.targets.find((entry) => entry.id === "opencode")?.setup?.model, "qwen3");

  // Set up again over Orvlet's unchanged write keeps the first backup.
  const again = await service.previewSetup({ request: request("opencode", "http://127.0.0.1:1/v1", "other") });
  const record2 = await service.applySetup({ request: request("opencode", "http://127.0.0.1:1/v1", "other"), beforeSha256: again.beforeSha256 });
  assert.equal(record2.backupPath, record.backupPath);

  // Changed after set-up: Restore refuses unless forced.
  await writeFile(configPath, `${JSON.stringify({ edited: true }, null, 2)}\n`);
  await assert.rejects(service.restoreSetup({ targetId: "opencode" }), /changed after Orvlet set it up/);
  assert.deepEqual(await service.restoreSetup({ targetId: "opencode", force: true }), { restored: "backup" });
  assert.equal(await readFile(configPath, "utf8"), original);
  await assert.rejects(service.restoreSetup({ targetId: "opencode" }), /was not set up by Orvlet/);

  // A file that did not exist is deleted by Restore.
  const piReq = request("pi", "http://127.0.0.1:1/v1", "qwen3");
  const piPreview = await service.previewSetup({ request: piReq });
  assert.equal(piPreview.exists, false);
  const piRecord = await service.applySetup({ request: piReq, beforeSha256: piPreview.beforeSha256 });
  assert.equal(piRecord.backupPath, null);
  const piPath = join(f.home, ".pi", "agent", "models.json");
  assert.equal((await stat(piPath)).mode & 0o777, 0o600);
  // Pi can now launch for that endpoint and model, not another model.
  await service.prepareLaunch({ request: piReq, cwd: f.cwd });
  assert.deepEqual(await service.restoreSetup({ targetId: "pi" }), { restored: "deleted" });
  await assert.rejects(stat(piPath), /ENOENT/);

  // Goose gets its own custom-provider file; Goose's config.yaml is never touched.
  const gooseReq = request("goose", "http://127.0.0.1:1/v1", "qwen3");
  const goosePath = join(f.home, ".config", "goose", "custom_providers", "orvlet-local.json");
  const goosePreview = await service.previewSetup({ request: gooseReq });
  assert.equal(goosePreview.path, goosePath);
  assert.equal(goosePreview.exists, false);
  const gooseRecord = await service.applySetup({ request: gooseReq, beforeSha256: goosePreview.beforeSha256 });
  assert.equal(gooseRecord.backupPath, null);
  const gooseWritten = JSON.parse(await readFile(goosePath, "utf8"));
  assert.equal(gooseWritten.name, "orvlet-local");
  assert.equal(gooseWritten.base_url, "http://127.0.0.1:1/v1/chat/completions");
  assert.deepEqual(gooseWritten.models, [{ name: "qwen3" }]);
  assert.equal((await stat(goosePath)).mode & 0o777, 0o600);
  await assert.rejects(stat(join(f.home, ".config", "goose", "config.yaml")), /ENOENT/);
  assert.equal((await service.list()).targets.find((entry) => entry.id === "goose")?.setup?.model, "qwen3");
  assert.deepEqual(await service.restoreSetup({ targetId: "goose" }), { restored: "deleted" });
  await assert.rejects(stat(goosePath), /ENOENT/);

  // Launch-only targets have no Set up.
  await assert.rejects(service.previewSetup({ request: request("aider", "http://127.0.0.1:1/v1", "m") }), /has no Set up/);
});

test("Set up and Restore write a linked config at its target and keep the link and mode", async (t) => {
  const f = await fixture(t);
  const dotfiles = join(f.home, "dotfiles");
  await mkdir(dotfiles);
  const target = join(dotfiles, "opencode.json");
  await writeFile(target, '{"theme":"x"}\n', { mode: 0o640 });
  const link = join(f.home, ".config", "opencode", "opencode.json");
  await mkdir(dirname(link), { recursive: true });
  await symlink(target, link);
  const service = createAgentLauncherService({ env: () => f.env, stateDir: join(f.home, "state") });
  const req = request("opencode", "http://127.0.0.1:1/v1", "m");
  const preview = await service.previewSetup({ request: req });
  await service.applySetup({ request: req, beforeSha256: preview.beforeSha256 });
  assert.equal((await lstat(link)).isSymbolicLink(), true, "still a link after Set up");
  assert.equal((await stat(target)).mode & 0o777, 0o640);
  assert.match(await readFile(target, "utf8"), /orvlet-local/);
  await service.restoreSetup({ targetId: "opencode" });
  assert.equal((await lstat(link)).isSymbolicLink(), true, "still a link after Restore");
  assert.equal(await readFile(target, "utf8"), '{"theme":"x"}\n');
  // A dangling link is refused, not replaced by a file.
  await rm(target);
  const again = await service.previewSetup({ request: req }).catch((error: Error) => error);
  if (!(again instanceof Error)) {
    await assert.rejects(service.applySetup({ request: req, beforeSha256: again.beforeSha256 }), /link to a missing file/);
  }
  assert.equal((await lstat(link)).isSymbolicLink(), true);
});

test("a launch passes the agents' config-folder variables through", async (t) => {
  const f = await fixture(t);
  await installFakes(f.bin);
  const service = createAgentLauncherService({
    env: () => ({ ...f.env, CODEX_HOME: join(f.home, "codex-home"), PI_CODING_AGENT_DIR: join(f.home, "pi"), HERMES_HOME: join(f.home, "hermes") }),
    stateDir: join(f.home, "state"),
    createId: () => "l1",
  });
  t.after(() => service.disposeAll());
  await service.prepareLaunch({ request: request("opencode", "http://127.0.0.1:1/v1", "m"), cwd: f.cwd });
  const launch = service.takeLaunch("l1");
  assert.equal(launch?.env.CODEX_HOME, join(f.home, "codex-home"));
  assert.equal(launch?.env.PI_CODING_AGENT_DIR, join(f.home, "pi"));
  assert.equal(launch?.env.HERMES_HOME, join(f.home, "hermes"));
});

test("Check runs each agent once against the endpoint and records the matrix", async (t) => {
  const f = await fixture(t);
  await installFakes(f.bin);
  const baseUrl = await modelServer(t);
  const service = createAgentLauncherService({ env: () => f.env, stateDir: join(f.home, "state"), checkTimeoutMs: 20_000 });

  const opencode = await service.check({ request: request("opencode", baseUrl, "good-model") });
  assert.equal(opencode.result, "passed", JSON.stringify(opencode));
  assert.equal(opencode.exitCode, 0);
  const codex = await service.check({ request: request("codex", baseUrl, "good-model", "openai-responses") });
  assert.equal(codex.result, "passed", JSON.stringify(codex));
  const claude = await service.check({ request: request("claude-code", baseUrl, "good-model", "anthropic-messages") });
  assert.equal(claude.result, "passed", JSON.stringify(claude));

  await assert.rejects(service.check({ request: request("pi", baseUrl, "good-model") }), /Set up Pi/);
  const piReq = request("pi", baseUrl, "good-model");
  const preview = await service.previewSetup({ request: piReq });
  await service.applySetup({ request: piReq, beforeSha256: preview.beforeSha256 });
  const pi = await service.check({ request: piReq });
  assert.equal(pi.result, "passed", JSON.stringify(pi));

  const failed = await service.check({ request: request("opencode", baseUrl, "bad-model") });
  assert.equal(failed.result, "failed");
  assert.match(failed.outputTail ?? "", /I cannot/);
  const crashed = await service.check({ request: request("aider", baseUrl, "good-model") });
  assert.equal(crashed.result, "failed");
  assert.equal(crashed.exitCode, 3);
  await assert.rejects(service.check({ request: request("open-webui", baseUrl, "m") }), /has no check/);

  const { checks } = await service.list();
  assert.deepEqual(
    checks.map((entry) => `${entry.targetId}:${entry.model}:${entry.result}`).sort(),
    [
      "aider:good-model:failed",
      "claude-code:good-model:passed",
      "codex:good-model:passed",
      "opencode:bad-model:failed",
      "opencode:good-model:passed",
      "pi:good-model:passed",
    ],
  );
  const stored = JSON.parse(await readFile(join(f.home, "state", "checks.json"), "utf8"));
  assert.equal(stored.version, 1);
  assert.equal((await stat(join(f.home, "state", "checks.json"))).mode & 0o777, 0o600);
});

test("Check times out and ends the agent", async (t) => {
  const f = await fixture(t);
  await fakeAgent(f.bin, "opencode", "setInterval(() => {}, 1000);");
  const service = createAgentLauncherService({ env: () => f.env, stateDir: join(f.home, "state"), checkTimeoutMs: 300 });
  const result = await service.check({ request: request("opencode", "http://127.0.0.1:1/v1", "m") });
  assert.equal(result.result, "failed");
  assert.equal(result.timedOut, true);
});
