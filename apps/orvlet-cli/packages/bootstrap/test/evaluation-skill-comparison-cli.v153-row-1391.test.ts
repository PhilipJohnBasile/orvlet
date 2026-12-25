// Source CLI comparison path with a local scripted model; no user provider or real model is used.
import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { createAcpHome } from "./acp-harness.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../../..");
const CLI_SOURCE = resolve(REPO_ROOT, "apps/orvlet-cli/packages/cli/src/main.ts");
const TSX_LOADER = resolve(REPO_ROOT, "node_modules/tsx/dist/loader.mjs");
const SKILL_NAME = "row1391-review";
const SKILL_MARKER = "ROW1391_SKILL_MARKER_Z7";

async function requestBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
}

function sendText(response: ServerResponse, text: string, stream: boolean): void {
  if (!stream) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      id: "row1391",
      created: 1,
      model: "fixture-model",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
    }));
    return;
  }
  response.writeHead(200, { "content-type": "text/event-stream" });
  const base = { id: "row1391", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
  response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
  response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
  response.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } })}\n\n`);
  response.end("data: [DONE]\n\n");
}

function sendNonStreamingText(response: ServerResponse): void {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({
    id: "row1391",
    created: 1,
    model: "fixture-model",
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: "Fixture title" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }));
}

function sendToolCall(
  response: ServerResponse,
  id: string,
  name: string,
  args: Record<string, unknown>,
  stream: boolean,
): void {
  const toolCall = { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
  if (!stream) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      id: "row1391",
      created: 1,
      model: "fixture-model",
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "", tool_calls: [toolCall] }, finish_reason: "tool_calls" }],
      usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
    }));
    return;
  }
  response.writeHead(200, { "content-type": "text/event-stream" });
  const base = { id: "row1391", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
  response.write(`data: ${JSON.stringify({
    ...base,
    choices: [{
      index: 0,
      delta: {
        role: "assistant",
        tool_calls: [{ index: 0, ...toolCall }],
      },
      finish_reason: null,
    }],
  })}\n\n`);
  response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
  response.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } })}\n\n`);
  response.end("data: [DONE]\n\n");
}

async function startComparisonModel(): Promise<{
  port: number;
  skillLoaded: boolean;
  readonly flow: string[];
  close(): Promise<void>;
}> {
  let skillCallIssued = false;
  let writeCallIssued = false;
  let skillLoaded = false;
  const flow: string[] = [];
  const server: Server = createServer((request, response) => {
    void (async () => {
      const body = await requestBody(request);
      if (!String(request.url).includes("/chat/completions")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model" }] }));
        return;
      }

      const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
      if (!offersTools) {
        if (body.stream) sendText(response, "Fixture title", true);
        else sendNonStreamingText(response);
        return;
      }

      const messages = (body.messages ?? []) as Array<{ role?: string }>;
      const lastMessage = messages.at(-1);
      const serialized = JSON.stringify(body);
      const isTreatment = serialized.includes("row1391source_with_skill");
      const toolNames = ((body.tools ?? []) as Array<{ function?: { name?: string } }>)
        .map((tool) => tool.function?.name ?? "unknown")
        .join("|");
      flow.push(
        `${offersTools ? "agent" : "side"}:${isTreatment ? "treatment" : "baseline"}:stream=${String(body.stream)}:tools=${toolNames}:last=${lastMessage?.role ?? "none"}/${("name" in (lastMessage ?? {}) ? (lastMessage as { name?: string }).name : "") ?? ""}:${String((lastMessage as { content?: unknown } | undefined)?.content ?? "").slice(-120)}`,
      );
      if (!isTreatment) {
        sendText(response, "The baseline has no comparison skill.", body.stream === true);
        return;
      }
      if (!skillCallIssued) {
        const tools = (body.tools ?? []) as Array<{ function?: { name?: string } }>;
        assert.ok(tools.some((tool) => tool.function?.name === "Skill"), "the treatment must retain the ordinary Skill tool");
        skillCallIssued = true;
        sendToolCall(response, "row1391-skill", "Skill", { skill: SKILL_NAME, args: "" }, body.stream === true);
        return;
      }
      if (!writeCallIssued) {
        skillLoaded = serialized.includes(SKILL_MARKER);
        if (!skillLoaded) {
          sendText(response, "The skill tool result did not contain the selected skill content.", body.stream === true);
          return;
        }
        const worktree = /([^\s"]+\/eval-worktrees\/row1391source_with_skill\/\d+)/u.exec(serialized)?.[1];
        assert.ok(worktree, "the treatment request must identify its isolated worktree");
        writeCallIssued = true;
        sendToolCall(response, "row1391-write", "Write", {
          file_path: join(worktree, "result.txt"),
          content: "applied skill",
        }, body.stream === true);
        return;
      }
      assert.equal(lastMessage?.role, "tool");
      sendText(response, "The treatment file was written.", body.stream === true);
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(error instanceof Error ? error.message : String(error));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No scripted model port.");
  return {
    port: address.port,
    get skillLoaded() { return skillLoaded; },
    flow,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

async function startTextModel(): Promise<{
  port: number;
  readonly requests: Record<string, unknown>[];
  close(): Promise<void>;
}> {
  const requests: Record<string, unknown>[] = [];
  const server: Server = createServer((request, response) => {
    void (async () => {
      if (!String(request.url).includes("/chat/completions")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model" }] }));
        return;
      }
      const body = await requestBody(request);
      requests.push(body);
      sendText(response, "The restricted evaluation is complete.", body.stream === true);
    })().catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(error instanceof Error ? error.message : String(error));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No scripted model port.");
  return {
    port: address.port,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

function runSourceCli(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<{
  exitCode: number | null;
  stdout: string;
  stderr: string;
}> {
  const child = spawn(process.execPath, ["--import", TSX_LOADER, CLI_SOURCE, ...args], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  return new Promise((resolveRun, reject) => {
    child.once("error", reject);
    child.once("close", (exitCode) => resolveRun({ exitCode, stdout, stderr }));
  });
}

test("source eval CLI runs the same case with and without an isolated local skill", { timeout: 240_000 }, async (t) => {
  const model = await startComparisonModel();
  const home = await createAcpHome(model.port);
  const originalEnvironment = new Map(Object.keys(home.env).map((key) => [key, process.env[key]]));
  t.after(async () => {
    await model.close();
    await home.cleanup();
    for (const [key, value] of originalEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const projectRoot = home.workspace;
  const skillDirectory = join(home.home, "selected-skill");
  await mkdir(join(projectRoot, "evals"), { recursive: true });
  await mkdir(skillDirectory, { recursive: true });
  await writeFile(
    join(skillDirectory, "SKILL.md"),
    `---\nname: ${SKILL_NAME}\ndescription: Create the result file for the review task.\n---\n${SKILL_MARKER}\nWhen asked, create result.txt containing applied skill.\n`,
  );
  await writeFile(
    join(projectRoot, "evals", "skill-comparison.yaml"),
    `name: skill-comparison\nprompt: Use the available skill to create result.txt.\ntimeout: 100\nassertions:\n  - type: fileContains\n    path: result.txt\n    text: applied skill\n`,
  );
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: projectRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Orvlet test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Orvlet test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Orvlet test");
  git("add", "evals/skill-comparison.yaml");
  git("commit", "-q", "-m", "Add skill comparison case");
  const fixture = git("rev-parse", "HEAD");

  const compactProfile = await runSourceCli(
    ["eval", "--cwd", projectRoot, "--model", "fixture/fixture-model", "--compare-skill", skillDirectory],
    REPO_ROOT,
    home.env,
  );
  assert.equal(compactProfile.exitCode, 2, `${compactProfile.stderr}\n${compactProfile.stdout}`);
  assert.match(compactProfile.stderr, /requires the Full prompt profile/u);
  assert.equal(model.flow.length, 0, "unsupported prompt profiles are refused before an evaluation agent starts");

  const providerConfigPath = home.env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE!;
  const personal = JSON.parse(await readFile(providerConfigPath, "utf8"));
  personal.config.modelConfigRules.providerModelRules = [
    { providerId: "fixture", modelId: "fixture-model", config: { properties: { contextWindow: 131_072, promptProfile: "full" } } },
  ];
  await writeFile(providerConfigPath, JSON.stringify(personal));

  const result = await runSourceCli(
    ["eval", "--cwd", projectRoot, "--model", "fixture/fixture-model", "--compare-skill", skillDirectory, "--run-id", "row1391source"],
    REPO_ROOT,
    home.env,
  );
  assert.equal(result.exitCode, 1, `${result.stderr}\n${result.stdout}`);
  assert.match(model.flow.join(", "), /treatment/u);
  assert.match(model.flow.join(", "), /baseline/u);
  assert.equal(model.skillLoaded, true, model.flow.join(", "));
  assert.match(result.stdout, /skill-comparison \/ fixture\/fixture-model: failed → passed/u, `${model.flow.join(", ")}\n${result.stderr}\n${result.stdout}`);
  assert.match(
    result.stdout,
    /Assertions: result\.txt contains "applied skill": fail → pass \(The file does not exist\. → no detail\)/u,
  );
  assert.match(result.stdout, /priced pairs/u);
  assert.equal(git("rev-parse", "HEAD"), fixture);
  assert.equal(git("worktree", "list", "--porcelain").split("\n").filter((line) => line.startsWith("worktree ")).length, 1);
  assert.match(await readFile(join(skillDirectory, "SKILL.md"), "utf8"), new RegExp(SKILL_MARKER, "u"));
});

test("source eval --restricted skips malformed user, project and MCP config with and without skill comparison", { timeout: 240_000 }, async (t) => {
  const model = await startTextModel();
  const home = await createAcpHome(model.port, undefined, {
    modelProperties: { contextWindow: 131_072, promptProfile: "full" },
  });
  const originalEnvironment = new Map(Object.keys(home.env).map((key) => [key, process.env[key]]));
  home.env.ORVLET_LOG_CONSOLE = "1";
  home.env.ORVLET_LOG_DIR = join(home.home, "logs");
  t.after(async () => {
    await model.close();
    await home.cleanup();
    for (const [key, value] of originalEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const projectRoot = home.workspace;
  const selectedSkill = join(home.home, "selected-skill");
  await mkdir(join(projectRoot, "evals"), { recursive: true });
  await mkdir(join(projectRoot, ".orvlet"), { recursive: true });
  await mkdir(join(projectRoot, ".agents"), { recursive: true });
  await mkdir(join(home.home, ".agents"), { recursive: true });
  await mkdir(selectedSkill, { recursive: true });
  await writeFile(join(projectRoot, "README.md"), "restricted fixture\n");
  await writeFile(
    join(projectRoot, "evals", "restricted-preflight.yaml"),
    "name: restricted-preflight\nprompt: Complete this restricted evaluation.\ntimeout: 100\nassertions:\n  - type: fileUnchanged\n    path: README.md\n",
  );
  await writeFile(join(selectedSkill, "SKILL.md"), "---\nname: restricted-review\ndescription: A restricted skill comparison fixture.\n---\nUse this skill when available.\n");
  await writeFile(join(home.home, ".orvlet", "cli", "config.json"), "{ malformed user runtime config");
  await writeFile(join(home.home, ".agents", "mcp.json"), "{ malformed user MCP config");
  await writeFile(join(projectRoot, ".orvlet", "config.json"), "{ malformed project runtime config");
  await writeFile(join(projectRoot, ".agents", "mcp.json"), "{ malformed project MCP config");

  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: projectRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Orvlet test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Orvlet test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Orvlet test");
  git("add", "README.md", "evals/restricted-preflight.yaml", ".orvlet/config.json", ".agents/mcp.json");
  git("commit", "-q", "-m", "Add restricted evaluation fixture");

  const ordinary = await runSourceCli(
    ["eval", "--restricted", "--json", "--model", "fixture/fixture-model", "--cwd", projectRoot],
    REPO_ROOT,
    home.env,
  );
  assert.equal(ordinary.exitCode, 0, `${ordinary.stderr}\n${ordinary.stdout}`);
  assert.match(ordinary.stdout, /"type":"result"/u);
  assert.doesNotMatch(ordinary.stderr, /config\.file\.invalid|Config file failed to load/u);

  const paired = await runSourceCli(
    ["eval", "--restricted", "--model", "fixture/fixture-model", "--cwd", projectRoot, "--compare-skill", selectedSkill],
    REPO_ROOT,
    home.env,
  );
  assert.equal(paired.exitCode, 0, `${paired.stderr}\n${paired.stdout}`);
  assert.match(paired.stdout, /restricted-preflight \/ fixture\/fixture-model: passed → passed/u);
  assert.doesNotMatch(paired.stderr, /config\.file\.invalid|Config file failed to load/u);
  assert.ok(model.requests.length >= 3, "the single and paired restricted runs reached the configured local model");
});
