// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/browser-account-action-broker.test.ts
// specs/browser-account-actions-v153-row-1374.md, "The hold": the agent's trusted browser broker
// asks the task's running `js` call about a held account step and resubmits the same command once,
// with the challenge id in the envelope, only after an allow. The last tests run the real broker
// against the CLI's headless browser: a password change is handed back to the user.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import type { BrowserCommandResult, BrowserControlExecuteInput, BrowserControlPort } from "@orvlet/contracts";
import {
  BROWSER_ACCOUNT_ACTION_NO_APPROVER_MESSAGE,
  BROWSER_ACCOUNT_ACTION_STALE_MESSAGE,
  nodeReplBrowserBrokerRequestSchema,
  type BrowserCommand,
} from "@orvlet/shared";
import { EMPTY_WEB_DOMAIN_POLICY } from "@orvlet/shared/web-domain-policy";
import {
  BrowserSiteActivity,
  type BrowserAccountActionPrompt,
} from "../../core/src/permission/browser-site-activity.ts";
import { executeRequest } from "../src/app/node-repl-browser-broker.ts";
import {
  accountActionChallengeOf,
  executeWithAccountActionApproval,
} from "../src/app/node-repl-browser-account-action.ts";
import { buildProtocolPermissionOptions } from "../src/permission-options.ts";
import {
  createManagedCdpBrowserRuntime,
  resolveInstalledBrowserExecutable,
  type ManagedCdpBrowserRuntime,
} from "../../adapters/src/browser/index.ts";
import { loadPlaywrightChromium } from "../../adapters/src/browser/executable.ts";

const CHALLENGE_ID = "Abcdefghijklmnop_123";
const HELD: BrowserCommandResult = {
  ok: false,
  elapsedMs: 1,
  error: { code: "account_action_requires_user", message: "held", sideEffect: "none" },
  accountAction: {
    challengeId: CHALLENGE_ID,
    kind: "password-field",
    origin: "https://accounts.example.test",
    target: "New password",
    step: "type into",
  },
};
const FILL: BrowserCommand = { method: "fill", ref: "e3", value: "n3w-secret" };

function approver(answers: boolean[], prompts: BrowserAccountActionPrompt[] = []) {
  return {
    prompts,
    async ask(prompt: BrowserAccountActionPrompt) {
      prompts.push(prompt);
      return answers.shift() ?? false;
    },
  };
}

function recordingExecute(results: BrowserCommandResult[]) {
  const calls: Array<{ command: BrowserCommand; approval?: { challengeId: string } }> = [];
  return {
    calls,
    execute: async (command: BrowserCommand, approval?: { challengeId: string }) => {
      calls.push({ command, ...(approval ? { approval } : {}) });
      return results.shift() ?? { ok: true, elapsedMs: 1 };
    },
  };
}

test("an allowed step is sent again once, the same command with the challenge id in the envelope", async () => {
  const activity = new BrowserSiteActivity();
  const asked = approver([true]);
  const release = activity.registerAccountActionApprover("task-a", asked);
  const port = recordingExecute([HELD, { ok: true, elapsedMs: 2 }]);
  const result = await executeWithAccountActionApproval(
    { sessionId: "task-a", command: FILL },
    activity,
    new AbortController().signal,
    port.execute,
  );
  release();
  assert.equal(result.ok, true);
  assert.deepEqual(port.calls, [{ command: FILL }, { command: FILL, approval: { challengeId: CHALLENGE_ID } }]);
  // The user is asked about the step, never shown (or sent) what would be typed.
  assert.deepEqual(asked.prompts, [
    { kind: "password-field", origin: "https://accounts.example.test", target: "New password", step: "type into" },
  ]);
  assert.ok(!JSON.stringify(asked.prompts).includes("n3w-secret"));
});

test("a denied step is refused in the cell and never sent again", async () => {
  const activity = new BrowserSiteActivity();
  activity.registerAccountActionApprover("task-a", approver([false]));
  const port = recordingExecute([HELD]);
  await assert.rejects(
    executeWithAccountActionApproval({ sessionId: "task-a", command: FILL }, activity, new AbortController().signal, port.execute),
    {
      message:
        'You kept this account step (type into a password field ("New password") on https://accounts.example.test) for yourself, so it was not done. Ask the user to do it.',
    },
  );
  assert.equal(port.calls.length, 1);
});

test("a step held after the asking call ended is refused; a second hold is stale", async () => {
  const noApprover = recordingExecute([HELD]);
  await assert.rejects(
    executeWithAccountActionApproval({ sessionId: "task-a", command: FILL }, new BrowserSiteActivity(), new AbortController().signal, noApprover.execute),
    { message: BROWSER_ACCOUNT_ACTION_NO_APPROVER_MESSAGE },
  );
  assert.equal(noApprover.calls.length, 1);

  const activity = new BrowserSiteActivity();
  const release = activity.registerAccountActionApprover("task-a", approver([true]));
  const twice = recordingExecute([HELD, HELD]);
  await assert.rejects(
    executeWithAccountActionApproval({ sessionId: "task-a", command: FILL }, activity, new AbortController().signal, twice.execute),
    { message: BROWSER_ACCOUNT_ACTION_STALE_MESSAGE },
  );
  release();
  assert.equal(activity.accountActionApprover("task-a"), undefined, "released with its js call");
});

test("only a valid hold asks: other failures and malformed challenges pass through unchanged", async () => {
  const activity = new BrowserSiteActivity();
  const asked = approver([true]);
  activity.registerAccountActionApprover("task-a", asked);
  const malformed = { ...HELD, accountAction: { ...HELD.accountAction!, challengeId: "x" } };
  assert.equal(accountActionChallengeOf(malformed), undefined);
  const other: BrowserCommandResult = { ok: false, elapsedMs: 1, error: { code: "execution_error", message: "boom" } };
  for (const result of [malformed, other]) {
    const port = recordingExecute([result]);
    assert.deepEqual(
      await executeWithAccountActionApproval({ sessionId: "task-a", command: FILL }, activity, new AbortController().signal, port.execute),
      result,
    );
    assert.equal(port.calls.length, 1);
  }
  assert.equal(asked.prompts.length, 0);
});

test("a cell cannot carry an approval: the broker request and its command reject the field", () => {
  const base = {
    id: crypto.randomUUID(),
    op: "execute",
    runtimeScope: "main",
    token: "t".repeat(64),
    sessionId: "task-a",
    browserId: "cdp:1",
    browserGeneration: 1,
  };
  assert.equal(nodeReplBrowserBrokerRequestSchema.safeParse({ ...base, command: FILL }).success, true);
  assert.equal(
    nodeReplBrowserBrokerRequestSchema.safeParse({ ...base, command: { ...FILL, accountActionApproval: { challengeId: CHALLENGE_ID } } }).success,
    false,
  );
  assert.equal(
    nodeReplBrowserBrokerRequestSchema.safeParse({ ...base, command: FILL, accountActionApproval: { challengeId: CHALLENGE_ID } }).success,
    false,
  );
});

test("the account step prompt offers Allow once and Deny only", () => {
  const options = buildProtocolPermissionOptions({
    toolName: "BrowserAccountAction",
    input: { accountAction: HELD.accountAction },
    optionsPolicy: "account-action",
  } as never);
  assert.deepEqual(
    options.map((option) => [option.optionId, option.response.decision]),
    [
      ["allow_once", "allow"],
      ["deny", "deny"],
    ],
  );
  assert.ok(options.every((option) => !("permissionUpdates" in option.response)), "never a stored rule");
});

// ---------- the real broker against the CLI's headless browser ----------

const CHANGE_PASSWORD = `<!doctype html><title>Change password</title>
  <form action="/account/password/save">
    <input id="current" name="current" autocomplete="current-password" type="password" aria-label="Current password">
    <input id="next" name="next" autocomplete="new-password" type="password" aria-label="New password">
    <button id="save">Change password</button>
  </form>`;

let server: Server;
let origin = "";
const saves: Array<Record<string, string>> = [];
let runtime: ManagedCdpBrowserRuntime | undefined;
let skipReason: string | undefined;

before(async () => {
  try {
    resolveInstalledBrowserExecutable(await loadPlaywrightChromium());
  } catch (error) {
    skipReason = `No Chrome or Chromium on this machine: ${error instanceof Error ? error.message : String(error)}`;
    return;
  }
  server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/account/password/save") saves.push(Object.fromEntries(url.searchParams));
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(url.pathname === "/account/password" ? CHANGE_PASSWORD : "<!doctype html><title>Saved</title>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  runtime = createManagedCdpBrowserRuntime({ closeTimeoutMs: 5_000, loadPlaywright: loadPlaywrightChromium });
});

after(async () => {
  await runtime?.close();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Every request the backend saw, so the test can tell what ran. */
function observed(port: BrowserControlPort) {
  const inputs: BrowserControlExecuteInput[] = [];
  const wrapped: BrowserControlPort = {
    list: (input) => port.list(input),
    execute: async (input) => {
      inputs.push(input);
      return port.execute(input);
    },
  };
  return { inputs, port: wrapped };
}

async function brokerStep(port: BrowserControlPort, activity: BrowserSiteActivity, command: BrowserCommand) {
  const [browser] = await port.list({ sessionId: "task-a" });
  const request = nodeReplBrowserBrokerRequestSchema.parse({
    id: crypto.randomUUID(),
    op: "execute",
    runtimeScope: "main",
    token: "t".repeat(64),
    sessionId: "task-a",
    turnId: "turn-1",
    browserId: browser!.id,
    browserGeneration: browser!.generation,
    command,
  });
  return executeRequest(request, port, new AbortController().signal, activity, { sessionId: "task-a", turnId: "turn-1" }, async () => EMPTY_WEB_DOMAIN_POLICY);
}

test("headless CLI: a password change is handed back to the user when they deny it, whatever allowed the cell", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { inputs, port } = observed(runtime!.browserControlPort);
  const activity = new BrowserSiteActivity();
  const asked = approver([false, false]);
  const release = activity.registerAccountActionApprover("task-a", asked);
  try {
    const opened = await brokerStep(port, activity, { method: "navigate", url: `${origin}/account/password` });
    assert.equal(opened.ok, true);
    const fill: BrowserCommand = { method: "playwright", action: { name: "locator", selector: "#next", operation: "fill", value: "n3w-secret" } };
    await assert.rejects(brokerStep(port, activity, fill), {
      message: `You kept this account step (type into a password field ("New password") on ${origin}) for yourself, so it was not done. Ask the user to do it.`,
    });
    const save: BrowserCommand = { method: "playwright", action: { name: "locator", selector: "#save", operation: "click" } };
    await assert.rejects(brokerStep(port, activity, save), /You kept this account step \(click a sign-in or account form \("Change password"\)/u);
    assert.deepEqual(asked.prompts.map((prompt) => prompt.kind), ["password-field", "account-form-submit"]);
    assert.ok(!JSON.stringify(asked.prompts).includes("n3w-secret"));
    assert.ok(inputs.every((input) => input.accountActionApproval === undefined), "nothing was resubmitted");
    assert.equal(saves.length, 0, "the password was not changed");
  } finally {
    release();
  }
  // With the asking call ended, a held step is refused without asking.
  await assert.rejects(
    brokerStep(port, activity, { method: "playwright", action: { name: "locator", selector: "#next", operation: "fill", value: "x" } }),
    { message: BROWSER_ACCOUNT_ACTION_NO_APPROVER_MESSAGE },
  );
  assert.equal(saves.length, 0);
});

test("headless CLI: the user's Allow once lets exactly that step run", async (t) => {
  if (skipReason) return t.skip(skipReason);
  const { inputs, port } = observed(runtime!.browserControlPort);
  const activity = new BrowserSiteActivity();
  const release = activity.registerAccountActionApprover("task-a", approver([true, true, true]));
  try {
    assert.equal((await brokerStep(port, activity, { method: "navigate", url: `${origin}/account/password` })).ok, true);
    for (const [selector, value] of [["#current", "old-secret"], ["#next", "n3w-secret"]] as const) {
      const filled = await brokerStep(port, activity, { method: "playwright", action: { name: "locator", selector, operation: "fill", value } });
      assert.equal(filled.ok, true);
    }
    const saved = await brokerStep(port, activity, { method: "playwright", action: { name: "locator", selector: "#save", operation: "click" } });
    assert.equal(saved.ok, true);
    await brokerStep(port, activity, { method: "playwright", action: { name: "waitForURL", url: `${origin}/account/password/save**` } });
  } finally {
    release();
  }
  assert.deepEqual(saves, [{ current: "old-secret", next: "n3w-secret" }]);
  // Each step went to the backend twice: held, then once more with its own challenge.
  const resubmitted = inputs.filter((input) => input.accountActionApproval);
  assert.equal(resubmitted.length, 3);
  assert.equal(new Set(resubmitted.map((input) => input.accountActionApproval!.challengeId)).size, 3);
});
