// Shared launcher for real-Electron acceptance sessions: isolated HOME, mock keychain, loopback model,
// optional extra PATH directory (fake gh/glab) and a disposable project. Never touches real user data.
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";

export const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
export const { _electron } = require("playwright-core");

/** Polls `read` until it returns a truthy value or the timeout passes. */
export const until = async (read, label, timeoutMs = 60_000) => {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await read();
    if (last) return last;
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${label} (last: ${JSON.stringify(last)})`);
};

/**
 * Starts a scripted OpenAI-compatible server. `respond(text, body)` returns reply text or a tool call
 * (for chat completions, also a promise of one), `{ error: { status, body } }` for a provider HTTP
 * error, or `{ stall: true }` to hold a streamed reply open until the client disconnects.
 */
export async function startScriptedModel(respond) {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    const base0 = { id: "f", created: 1, model: "fixture-model" };
    if (typeof body.prompt === "string" && !body.messages) {
      // Raw (fill-in-the-middle) completions: POST /v1/completions.
      const step = respond(body.prompt, body, false, "completions") ?? { text: "" };
      requests.push({ offersTools: false, completions: true, text: body.prompt, body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...base0, object: "text_completion", choices: [{ index: 0, text: step.text ?? "", finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      return;
    }
    const text = JSON.stringify(body.messages ?? []);
    const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
    // `respond` may return a promise to hold a reply until the fixture releases it.
    const step = (await respond(text, body, offersTools)) ?? (offersTools ? { text: "Done." } : { text: "Fixture title" });
    // The Authorization header and model id let a fixture check the stored credential and model choice.
    requests.push({ offersTools, text, authorization: req.headers.authorization, model: body.model });
    if (step.error) {
      res.writeHead(step.error.status, { "content-type": "application/json" });
      res.end(step.error.body);
      return;
    }
    const base = { id: "f", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
    if (!body.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: step.text ?? "" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta, finish = null) => res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if (step.stall) {
      send({ role: "assistant", content: "Working" });
      await new Promise((done) => req.socket.once("close", done));
      return;
    }
    if (step.toolCall) {
      send({ role: "assistant", tool_calls: [{ index: 0, id: step.toolCall.id ?? "c1", type: "function", function: { name: step.toolCall.name, arguments: JSON.stringify(step.toolCall.arguments) } }] });
      send({}, "tool_calls");
    } else {
      send({ content: step.text });
      send({}, step.finishReason ?? "stop");
    }
    // `step.usage` lets a fixture report its own prompt token count (the context meter).
    res.write(`data: ${JSON.stringify({ ...base, choices: [], usage: step.usage ?? { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { port: server.address().port, requests, close: () => server.close() };
}

/**
 * The main window, whether it appeared before Playwright attached or after. `firstWindow()` alone
 * misses a window created during a slow start (the known "Timed out waiting for main window"), so a
 * window that already exists wins and a new one is awaited up to the launch timeout.
 */
async function firstWindowWithin(app, timeoutMs) {
  const start = Date.now();
  for (;;) {
    const existing = app.windows().find((window) => !window.isClosed());
    if (existing) return existing;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`Timed out waiting for the main window after ${timeoutMs} ms`);
    }
    await new Promise((done) => setTimeout(done, 200));
  }
}

/**
 * Launches the frozen desktop candidate against a disposable home. `workspace` projects are added to
 * the recent list. Returns { app, page, home, kill, close }.
 */
export async function launchDesktop({ modelPort, executablePath, useMockKeychain = true, disableGpu = true, extraPathDir, extraEnv = {}, omitEnv = [], setting = {}, workspaces, name = "session", beforeLaunch, watchdogMs = 280_000, launchTimeoutMs = 45_000, reuseFixture, modelProperties }) {
  // `reuseFixture` (the `fixture` of an earlier session) relaunches on the same HOME and profile,
  // keeping the settings that session wrote.
  const fixture = reuseFixture ?? (await createAcpHome(modelPort, undefined, modelProperties ? { modelProperties } : {}));
  const dir = fixture.home;
  if (beforeLaunch) await beforeLaunch(fixture);
  const projects = workspaces?.length ? workspaces : [fixture.workspace];
  if (!reuseFixture) await writeFile(
    join(dir, ".orvlet/v2/setting.json"),
    JSON.stringify({
      chromiumHardwareAcceleration: false,
      settingsSyncFirstRunPromptHandled: true,
      lastWorkspaceSession: [{ kind: "local", workspacePath: projects[0], workspacePurpose: "project" }],
      recentProjects: projects,
      ...setting,
    }),
  );
  if (extraPathDir) {
    // The Host rebuilds PATH from a login shell (runtimeLoginShellEnvCapture). The isolated HOME's
    // own profile keeps the fake tools first, so a real installed CLI is never reached.
    const line = `export PATH="${extraPathDir}:$PATH"\n`;
    await writeFile(join(dir, ".zprofile"), line);
    await writeFile(join(dir, ".zshrc"), line);
    await writeFile(join(dir, ".bash_profile"), line);
  }
  const env = {
    ...fixture.env,
    SHELL: "/bin/zsh",
    ...(extraPathDir ? { PATH: `${extraPathDir}:${fixture.env.PATH}` } : {}),
    ORVLET_DESKTOP_HOME_DIR: dir,
    ORVLET_DESKTOP_USER_DATA_DIR: join(dir, "electron-profile"),
    ORVLET_DESKTOP_SESSION_DATA_DIR: join(dir, "electron-session"),
    ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet ${name} ${process.pid}`,
    ORVLET_HOME: join(dir, ".orvlet"),
    // Never probe the default local runtime ports (Ollama 11434, LM Studio 1234, …) of the real user.
    ORVLET_LOCAL_RUNTIME_DETECTION: "off",
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    ...extraEnv,
  };
  // For example SSH_AUTH_SOCK, so the user's SSH agent keys are never offered to a test server.
  for (const key of omitEnv) delete env[key];
  const app = await _electron.launch({
    executablePath: executablePath ?? require("electron"),
    args: [...(useMockKeychain ? ["--use-mock-keychain"] : []), ...(disableGpu ? ["--disable-gpu"] : []), ...(executablePath ? [] : [join(root, "packages/desktop")])],
    env,
    timeout: launchTimeoutMs,
  });
  const pid = app.process().pid;
  const logs = [];
  app.process().stdout.on("data", (c) => logs.push(String(c)));
  app.process().stderr.on("data", (c) => logs.push(String(c)));
  const page = await firstWindowWithin(app, launchTimeoutMs);
  page.setDefaultTimeout(30_000);
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  const kill = () => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  };
  const watchdog = setTimeout(kill, watchdogMs);
  try {
    await page.getByTestId("v4-composer-input").waitFor({ timeout: launchTimeoutMs });
  } catch (error) {
    clearTimeout(watchdog);
    const outDir = process.env.ORVLET_TEST_OUT_DIR;
    const windows = [];
    for (const [index, candidate] of app.windows().entries()) {
      const url = candidate.url();
      const body = await candidate.locator("body").innerText({ timeout: 2_000 }).catch(() => "");
      windows.push({ index, url, body });
      console.error(`[launchDesktop] window ${index} ${url}\n${body.slice(0, 1_500)}`);
      if (outDir) {
        await mkdir(outDir, { recursive: true });
        await candidate.screenshot({ path: join(outDir, `main-window-timeout-${index}.png`) }).catch(() => {});
      }
    }
    if (outDir) {
      await writeFile(join(outDir, "startup-failure.json"), JSON.stringify({ pageErrors, windows, logs: logs.join("") }, null, 2)).catch(() => {});
    }
    await page.screenshot({ path: join(dir, "startup-failure.png") }).catch(() => {});
    await writeFile(join(dir, "startup-failure.json"), JSON.stringify({ pageErrors, url: page.url(), body: await page.locator("body").innerText().catch(() => ""), logs: logs.join("") }, null, 2));
    await app.close().catch(() => {}); kill();
    throw new Error(`Desktop fixture failed to open; diagnostics: ${dir}`, { cause: error });
  }
  return {
    app,
    page,
    home: dir,
    fixture,
    logs,
    pageErrors,
    kill,
    async close() {
      clearTimeout(watchdog);
      // A quit the app holds open (for example the native "quit while tasks run?" confirmation, which
      // Playwright cannot answer) must not hang the fixture: give it 20 s, then kill the process group.
      await Promise.race([app.close().catch(() => {}), delay(20_000)]);
      kill();
      // Which agent bundle the desktop started (it must be this worktree's build).
      const agent = [...new Set(logs.join("").match(/\/[^\s'"]*orvlet\.cjs/gu) ?? [])];
      console.log(`AGENT_BUNDLE ${agent.join(" ") || "(not logged)"}`);
      await writeFile(join(dir, "app.log"), logs.join("")).catch(() => {});
    },
  };
}
