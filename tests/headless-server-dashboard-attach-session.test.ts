// Run with: pnpm exec tsx --test tests/headless-server-dashboard-attach-session.test.ts
// Combines the real dashboard and attach PTY clients against one built headless server and run.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import * as pty from "node-pty";
import { chromium, type Browser } from "playwright-core";
import test, { after, before } from "node:test";
import {
  CLI_BUNDLE,
  api,
  cliBundleAvailable,
  createTestHome,
  runCli,
  startFakeModel,
  startServe,
  waitFor,
  type FakeModel,
  type RunningServe,
  type TestHome,
} from "./support/headlessServer.ts";

const chromeExecutable = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const skip = !cliBundleAvailable || !existsSync(chromeExecutable) || process.platform === "win32";

let model: FakeModel | undefined;
let home: TestHome | undefined;
let serve: RunningServe | undefined;
let browser: Browser | undefined;
let terminal: pty.IPty | undefined;

type PtyExit = { exitCode: number; signal?: number };

before(async () => {
  if (skip) return;
  // The runtime also sends a tool-offering "memory extraction" request after a turn, concurrently
  // with this test's follow-ups. It used to shift the scripted follow-up answer off the queue (the
  // follow-up then got the default reply) when load delayed it into the follow-up window. Answer
  // it by content so the script only serves run turns.
  model = await startFakeModel([], {
    respond: (body) => {
      const last = (body.messages as Array<{ role: string; content: unknown }> | undefined)?.at(-1);
      return JSON.stringify(last?.content ?? "").includes("memory extraction subagent")
        ? { text: ["No memory changes."] }
        : undefined;
    },
  });
  home = await createTestHome(model.port, "orvlet-dashboard-attach-session-");
  serve = await startServe(["--workspace", home.workspace], home.env, home.workspace);
  browser = await chromium.launch({ headless: true, executablePath: chromeExecutable });
});

after(async () => {
  if (terminal) {
    try {
      terminal.kill();
    } catch {
      // The PTY has already exited.
    }
  }
  await browser?.close();
  await serve?.stop();
  await model?.close();
  await home?.cleanup();
});

function plainTerminalText(value: string): string {
  // eslint-disable-next-line no-control-regex -- ANSI escape sequences are control characters by definition.
  return value.replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "").replaceAll("\r", "\n");
}

test(
  "the dashboard and attach PTY share one approved run, and either client can continue it",
  { skip, timeout: 240_000 },
  async () => {
    assert.ok(model && home && serve && browser);
    const activeModel = model;
    const activeHome = home;
    const activeServe = serve;
    const activeBrowser = browser;
    const target = join(activeHome.workspace, "dashboard-pty-approved.txt");
    activeModel.script.push(
      {
        toolCall: {
          id: "dashboard-pty-write",
          name: "Write",
          arguments: { file_path: target, content: "approved in dashboard\n" },
        },
      },
      { text: ["The dashboard-approved write completed."] },
    );

    const device = await runCli(
      ["serve", "devices", "add", "--name", "combined-browser", "--role", "start"],
      {
        env: activeHome.env,
        cwd: activeHome.workspace,
      },
    );
    assert.equal(device.code, 0, device.stderr);
    const token = device.stdout.trim().split("\n").at(-1)!;
    assert.match(token, /^orvs1\./u);

    const context = await activeBrowser.newContext();
    const externalAttempts: string[] = [];
    const browserRequests: string[] = [];
    await context.route("**/*", async (route) => {
      const requestUrl = new URL(route.request().url());
      if (requestUrl.origin !== new URL(activeServe.url).origin) {
        externalAttempts.push(requestUrl.origin);
        await route.abort();
        return;
      }
      await route.continue();
    });
    const page = await context.newPage();
    page.on("request", (request) => browserRequests.push(request.url()));
    const pageErrors: string[] = [];
    let terminalOutput = "";
    page.on("pageerror", (error) => pageErrors.push(error.message));

    try {
      const response = await page.goto(`${activeServe.url}/`);
      assert.equal(response?.status(), 200);
      assert.match(
        response?.headers()["content-security-policy"] ?? "",
        /^default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'/u,
      );

      await page.locator("#token").fill(token);
      await page.getByRole("button", { name: "Connect" }).click();
      await page.waitForFunction(
        () => document.querySelector("#app")?.hasAttribute("hidden") === false,
        undefined,
        { timeout: 10_000 },
      );

      await page.locator("#cwd").fill(activeHome.workspace);
      await page.locator("#prompt").fill("Create a file after I approve it");
      await page.locator("#start").click();
      await page.waitForFunction(
        () => Boolean(document.querySelector("#approvals button")),
        undefined,
        { timeout: 90_000 },
      );
      assert.equal(existsSync(target), false, "the tool has not run before browser approval");

      const approvalButton = page.getByRole("button", { name: /^allow once$/iu });
      assert.equal(
        await approvalButton.count(),
        1,
        "the dashboard shows the runtime's one-time approval option",
      );
      await approvalButton.click();
      await waitFor(
        async () =>
          (await readFile(target, "utf8").catch(() => "")) === "approved in dashboard\n" ||
          undefined,
        90_000,
        "approved file write",
      );
      await page.waitForFunction(
        () =>
          document
            .querySelector("#log")
            ?.textContent?.includes("The dashboard-approved write completed.") === true,
        undefined,
        { timeout: 90_000 },
      );

      const runId = await page.evaluate(() => {
        const match = document.querySelector("#run-title")?.textContent?.match(/^Run (.+)$/u);
        return match?.[1] ?? null;
      });
      assert.ok(runId, "the dashboard opened its new run");
      const initialRun = await api(activeServe, token, "GET", `/v1/runs/${runId}`);
      assert.equal(initialRun.status, 200);
      assert.equal(initialRun.body.run.id, runId);
      const sessionId = initialRun.body.run.sessionId as string | undefined;
      await waitFor(
        async () => {
          const current = await api(activeServe, token, "GET", `/v1/runs/${runId}`);
          return current.body.run.status === "idle" ? true : undefined;
        },
        30_000,
        "dashboard-started run returned to idle",
      );

      activeModel.script.push({ text: ["The attached terminal follow-up completed."] });
      let finishExit!: (event: PtyExit) => void;
      const exitPromise = new Promise<PtyExit>((resolve) => (finishExit = resolve));
      const env = Object.fromEntries(
        Object.entries(activeHome.env).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      );
      terminal = pty.spawn(
        process.execPath,
        [
          CLI_BUNDLE,
          "attach",
          runId,
          "--url",
          activeServe.url,
          "--token-file",
          join(activeHome.home, ".orvlet", "cli", "serve", "owner.token"),
        ],
        { cwd: activeHome.workspace, env, cols: 100, rows: 30, name: "xterm-256color" },
      );
      terminal.onData((chunk) => (terminalOutput += chunk));
      terminal.onExit(finishExit);
      const normalizedTerminal = () => plainTerminalText(terminalOutput);
      await waitFor(
        () =>
          normalizedTerminal().includes("The dashboard-approved write completed.")
            ? true
            : undefined,
        30_000,
        "attached terminal received the existing run events",
      );

      terminal.write("Continue from the attached terminal\r");
      await waitFor(
        async () => {
          const response = await api(activeServe, token, "GET", `/v1/runs/${runId}/events`);
          return (
            response.body.events as Array<{ type: string; data: Record<string, unknown> }>
          ).some(
            (event) =>
              event.type === "user_message" &&
              event.data.text === "Continue from the attached terminal",
          )
            ? true
            : undefined;
        },
        30_000,
        "terminal follow-up admission to the dashboard run",
      );
      try {
        await waitFor(
          () =>
            normalizedTerminal().includes("The attached terminal follow-up completed.")
              ? true
              : undefined,
          30_000,
          "terminal follow-up response",
        );
      } catch (error) {
        const [runState, eventState] = await Promise.all([
          api(activeServe, token, "GET", `/v1/runs/${runId}`),
          api(activeServe, token, "GET", `/v1/runs/${runId}/events`),
        ]);
        const eventSummary = (
          eventState.body.events as Array<{ seq: number; type: string; data: Record<string, unknown> }>
        ).map((event) => ({
          seq: event.seq,
          type: event.type,
          ...(event.type === "user_message" || event.type === "agent_message_chunk"
            ? { text: event.data.text }
            : {}),
          ...(event.type === "turn_end" ? { stopReason: event.data.stopReason } : {}),
          ...(event.type === "error" ? { message: event.data.message } : {}),
        }));
        const requestKinds = activeModel.turnRequests.map((body) => {
          const users = ((body.messages ?? []) as Array<{ role: string; content: unknown }>).filter(
            (entry) => entry.role === "user",
          );
          const lastUser = JSON.stringify(users.at(-1)?.content ?? "");
          return lastUser.includes("memory extraction subagent")
            ? "memory-extraction"
            : lastUser.slice(0, 80);
        });
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}; terminal=${normalizedTerminal()}; run=${JSON.stringify(runState.body.run)}; events=${JSON.stringify(eventSummary)}; model turns=${activeModel.turnRequests.length}; requests=${JSON.stringify(requestKinds)}; scripted responses left=${activeModel.script.length}`,
        );
      }
      await page.waitForFunction(
        () =>
          document
            .querySelector("#log")
            ?.textContent?.includes("The attached terminal follow-up completed.") === true,
        undefined,
        { timeout: 30_000 },
      );
      await waitFor(
        async () => {
          const current = await api(activeServe, token, "GET", `/v1/runs/${runId}`);
          return current.body.run.status === "idle" ? true : undefined;
        },
        30_000,
        "shared run returned to idle after terminal follow-up",
      );

      terminal.write("/quit\r");
      let exitTimeout: NodeJS.Timeout | undefined;
      const exit = await Promise.race([
        exitPromise,
        new Promise<never>((_, reject) => {
          exitTimeout = setTimeout(
            () => reject(new Error(`attach did not exit after /quit:\n${normalizedTerminal()}`)),
            15_000,
          );
        }),
      ]);
      if (exitTimeout) clearTimeout(exitTimeout);
      assert.equal(exit.exitCode, 0, normalizedTerminal());
      terminal = undefined;

      const afterDetach = await api(activeServe, token, "GET", `/v1/runs/${runId}`);
      assert.equal(
        afterDetach.body.run.status,
        "idle",
        "quitting the terminal detaches without closing the server-owned run",
      );
      assert.equal(
        afterDetach.body.run.id,
        initialRun.body.run.id,
        "the dashboard and terminal used the same run",
      );
      if (sessionId)
        assert.equal(
          afterDetach.body.run.sessionId,
          sessionId,
          "the run retained its original ACP session",
        );

      activeModel.script.push({ text: ["The dashboard follow-up after detach completed."] });
      await page.locator("#message").fill("Continue from the browser after terminal detach");
      await page.locator("#send").click();
      await waitFor(
        async () => {
          const response = await api(activeServe, token, "GET", `/v1/runs/${runId}/events`);
          return (
            response.body.events as Array<{ type: string; data: Record<string, unknown> }>
          ).some(
            (event) =>
              event.type === "user_message" &&
              event.data.text === "Continue from the browser after terminal detach",
          )
            ? true
            : undefined;
        },
        30_000,
        "browser follow-up admission after terminal detach",
      );
      await page.waitForFunction(
        () =>
          document
            .querySelector("#log")
            ?.textContent?.includes("The dashboard follow-up after detach completed.") === true,
        undefined,
        { timeout: 30_000 },
      );
      await waitFor(
        async () => {
          const current = await api(activeServe, token, "GET", `/v1/runs/${runId}`);
          return current.body.run.status === "idle" ? true : undefined;
        },
        30_000,
        "same run returned to idle after browser follow-up",
      );

      assert.equal(await page.locator("#run-title").textContent(), `Run ${runId}`);
      assert.deepEqual(
        externalAttempts,
        [],
        "the dashboard made no requests outside the serve origin",
      );
      assert.ok(
        browserRequests.length >= 6,
        "the browser loaded assets and used the shared-run API",
      );
      assert.ok(
        browserRequests.every((url) => new URL(url).origin === new URL(activeServe.url).origin),
      );
      assert.deepEqual(
        pageErrors,
        [],
        "the dashboard completed both follow-ups without browser errors",
      );
    } finally {
      await context.close();
    }
  },
);
