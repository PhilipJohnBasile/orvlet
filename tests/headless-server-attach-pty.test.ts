// Run with: pnpm exec tsx --test tests/headless-server-attach-pty.test.ts
// Drives the real `orvlet attach --new` client through a PTY against a real serve process.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import * as pty from "node-pty";
import test, { after, before } from "node:test";
import {
  CLI_BUNDLE,
  api,
  cliBundleAvailable,
  createTestHome,
  ownerToken,
  startFakeModel,
  startServe,
  waitFor,
  type FakeModel,
  type RunningServe,
  type TestHome,
} from "./support/headlessServer.ts";

const skip = !cliBundleAvailable || process.platform === "win32";

let model: FakeModel | undefined;
let home: TestHome | undefined;
let serve: RunningServe | undefined;
let terminal: pty.IPty | undefined;

type PtyExit = { exitCode: number; signal?: number };

before(async () => {
  if (skip) return;
  // The runtime also sends a tool-offering "memory extraction" request after a turn, concurrently
  // with this test's follow-up. It used to shift the scripted follow-up answer off the queue (the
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
  home = await createTestHome(model.port, "orvlet-attach-pty-");
  serve = await startServe(["--workspace", home.workspace], home.env, home.workspace);
});

after(async () => {
  if (terminal) {
    try {
      terminal.kill();
    } catch {
      // The PTY has already exited.
    }
  }
  await serve?.stop();
  await model?.close();
  await home?.cleanup();
});

function plainTerminalText(value: string): string {
  // eslint-disable-next-line no-control-regex -- ANSI escape sequences are control characters by definition.
  return value.replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, "").replaceAll("\r", "\n");
}

test("attach uses the displayed approval choice, streams a follow-up and quits without closing the run", { skip, timeout: 240_000 }, async () => {
  assert.ok(model && home && serve);
  const activeModel = model;
  const activeHome = home;
  const activeServe = serve;
  const owner = await ownerToken(activeHome.home);
  const target = join(activeHome.workspace, "pty-approved.txt");
  activeModel.script.push(
    { toolCall: { id: "pty-write", name: "Write", arguments: { file_path: target, content: "approved in PTY\n" } } },
    { text: ["PTY approval accepted."] },
  );

  let output = "";
  let finishExit!: (event: PtyExit) => void;
  const exitPromise = new Promise<PtyExit>((resolve) => (finishExit = resolve));
  const env = Object.fromEntries(Object.entries(activeHome.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  terminal = pty.spawn(
    process.execPath,
    [CLI_BUNDLE, "attach", "--new", "--cwd", activeHome.workspace, "Write one file after approval"],
    { cwd: activeHome.workspace, env, cols: 100, rows: 30, name: "xterm-256color" },
  );
  terminal.onData((chunk) => (output += chunk));
  terminal.onExit(finishExit);

  const normalized = () => plainTerminalText(output);
  await waitFor(() => (/\[approval [^\]]+\]/u.test(normalized()) ? true : undefined), 90_000, "terminal approval prompt");
  assert.match(normalized(), /1\. Allow once/iu, "the terminal printed the one-time approval option");
  assert.equal(existsSync(target), false, "the tool remains stopped until the user selects an offered option");

  const runId = await waitFor(async () => {
    const listed = await api(activeServe, owner, "GET", "/v1/runs");
    return (listed.body.runs as Array<{ id: string }>).at(0)?.id;
  }, 30_000, "run created by attach");
  const beforeApproval = await api(activeServe, owner, "GET", `/v1/runs/${runId}`);
  assert.equal(beforeApproval.status, 200);
  assert.equal(beforeApproval.body.run.pendingApprovals.length, 1);

  terminal.write("/allow 1\r");
  await waitFor(async () => (await readFile(target, "utf8").catch(() => "")) === "approved in PTY\n" || undefined, 90_000, "approved file write");
  await waitFor(() => (/PTY approval accepted\./u.test(normalized()) ? true : undefined), 90_000, "first streamed answer");
  await waitFor(async () => {
    const current = await api(activeServe, owner, "GET", `/v1/runs/${runId}`);
    return current.body.run.status === "idle" ? true : undefined;
  }, 30_000, "run returned to idle before the follow-up");
  activeModel.script.push({ text: ["PTY follow-up received."] });

  terminal.write("Please continue\r");
  try {
    await waitFor(async () => {
      const response = await api(activeServe, owner, "GET", `/v1/runs/${runId}/events`);
      return (response.body.events as Array<{ type: string; data: Record<string, unknown> }>).some(
        (event) => event.type === "user_message" && event.data.text === "Please continue",
      )
        ? true
        : undefined;
    }, 30_000, "attach follow-up admission");
  } catch (error) {
    const runState = await api(activeServe, owner, "GET", `/v1/runs/${runId}`);
    throw new Error(`${error instanceof Error ? error.message : String(error)}; terminal=${normalized()}; run=${JSON.stringify(runState.body.run)}; model turns=${activeModel.turnRequests.length}`);
  }
  try {
    await waitFor(() => (/PTY follow-up received\./u.test(normalized()) ? true : undefined), 30_000, "follow-up streamed answer");
  } catch (error) {
    const [runState, eventState] = await Promise.all([
      api(activeServe, owner, "GET", `/v1/runs/${runId}`),
      api(activeServe, owner, "GET", `/v1/runs/${runId}/events`),
    ]);
    const eventSummary = (eventState.body.events as Array<{ seq: number; type: string; data: Record<string, unknown> }>).map((event) => ({
      seq: event.seq,
      type: event.type,
      ...(event.type === "user_message" ? { text: event.data.text } : {}),
      ...(event.type === "turn_end" ? { stopReason: event.data.stopReason } : {}),
      ...(event.type === "error" ? { message: event.data.message } : {}),
    }));
    throw new Error(`${error instanceof Error ? error.message : String(error)}; terminal=${normalized()}; run=${JSON.stringify(runState.body.run)}; events=${JSON.stringify(eventSummary)}; model turns=${activeModel.turnRequests.length}; scripted responses left=${activeModel.script.length}`);
  }
  await waitFor(async () => {
    const current = await api(activeServe, owner, "GET", `/v1/runs/${runId}`);
    return current.body.run.status === "idle" ? true : undefined;
  }, 30_000, "run returned to idle before detach");
  terminal.write("/quit\r");
  let timeout: NodeJS.Timeout | undefined;
  const exit = await Promise.race([
    exitPromise,
    new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error(`attach did not exit after /quit:\n${normalized()}`)), 15_000);
    }),
  ]);
  if (timeout) clearTimeout(timeout);
  assert.equal(exit.exitCode, 0, normalized());

  const remaining = await api(activeServe, owner, "GET", `/v1/runs/${runId}`);
  assert.equal(remaining.body.run.status, "idle", "quitting the terminal detaches while the server-owned run remains live");
  assert.equal(await readFile(target, "utf8"), "approved in PTY\n");
});
