// Owner-present LIVE Telegram acceptance for specs/messaging-channels.md (ledger row 565).
//
// Unlike tests/fixtures/messaging-channels-real-app.mjs, this run talks to the real Telegram Bot API
// (api.telegram.org) with the owner's own bot token. It never sets the loopback test override, so
// the production connector, supervisor, pairing, controller and window host are exercised end to
// end. Only the model is a scripted local fixture: this run qualifies the Telegram bridge, not a
// model.
//
// It needs a person: the owner sends two direct messages to the bot from Telegram and types back
// what the bot answered. Run it from an interactive terminal:
//   node tests/fixtures/messaging-channels-live-telegram-owner.mjs [receipt-output-dir]
// The token is read from a hidden prompt (or from the file named by
// ORVLET_ROW565_TELEGRAM_TOKEN_FILE). It is typed into Settings only, never printed, logged or
// written to the receipt, and the channel is removed (token deleted) before the app quits.
//
// ORVLET_ROW565_LOOPBACK_DRY_RUN=1 rehearses the same script against the loopback Telegram fake
// (tests/messaging-channels-fakes.ts), answering its own prompts. It checks the script, not
// Telegram: its receipt says liveTelegram=false and it satisfies no live gate.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { FakePlatforms, waitFor } from "../messaging-channels-fakes.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const require = createRequire(join(root, "packages/desktop/package.json"));
const { _electron } = require("playwright-core");

const dryRun = process.env.ORVLET_ROW565_LOOPBACK_DRY_RUN === "1";
if (!dryRun && !process.stdin.isTTY) {
  console.error("This acceptance needs a person at an interactive terminal (it asks for the bot token and codes).");
  process.exit(2);
}
if (!dryRun && process.env.ORVLET_MESSAGING_CHANNELS_TEST_API_BASE_URL) {
  console.error("Unset ORVLET_MESSAGING_CHANNELS_TEST_API_BASE_URL: this run must reach the real Telegram API.");
  process.exit(2);
}

/** Reads one line without echoing it (for the token). */
function askHidden(question) {
  return new Promise((done, fail) => {
    process.stdout.write(question);
    const input = process.stdin;
    let value = "";
    input.setRawMode(true);
    input.resume();
    input.setEncoding("utf8");
    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") {
          input.setRawMode(false);
          input.pause();
          input.off("data", onData);
          process.stdout.write("\n");
          done(value);
          return;
        }
        if (char === "\u0003") {
          input.setRawMode(false);
          fail(new Error("Cancelled."));
          return;
        }
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1);
        else value += char;
      }
    };
    input.on("data", onData);
  });
}

/** Reads one visible line. */
function ask(question) {
  return new Promise((done) => {
    process.stdout.write(question);
    const input = process.stdin;
    input.resume();
    input.setEncoding("utf8");
    let value = "";
    const onData = (chunk) => {
      value += chunk;
      const end = value.search(/\r|\n/u);
      if (end === -1) return;
      input.off("data", onData);
      input.pause();
      done(value.slice(0, end).trim());
    };
    input.on("data", onData);
  });
}

const tokenFile = process.env.ORVLET_ROW565_TELEGRAM_TOKEN_FILE;
const token = dryRun
  ? "123456789:AAdryRunTelegramTokenValue_0123456789"
  : (tokenFile ? await readFile(tokenFile, "utf8") : await askHidden("Telegram bot token from @BotFather (hidden): ")).trim();
let fakePlatforms;
if (dryRun) {
  fakePlatforms = new FakePlatforms({
    telegramToken: token,
    slackBotToken: "xoxb-unused-0123456789",
    slackAppToken: "xapp-unused-0123456789",
    discordToken: "discord.unused.0123456789abcdef",
  });
  await fakePlatforms.start();
}
if (!/^\d{5,}:[A-Za-z0-9_-]{30,}$/u.test(token)) {
  console.error("That does not look like a Telegram bot token (digits, a colon, then about 35 characters).");
  process.exit(2);
}

const outDir = resolve(process.argv[2] ?? join(root, "docs/parity-workstreams/receipts/missing-easiest-first-20261009/row565/live-telegram"));
const nonce = randomBytes(4).toString("hex").slice(0, 6).toUpperCase();
const answer = `Orvlet live Telegram check: this answer streamed back from Orvlet. Code ${nonce}`;
// Three chunks with a pause, so the reply is sent first and then edited in place.
const model = await startFakeModel([{ text: [answer.slice(0, 20), answer.slice(20, 50), answer.slice(50)], delayMs: 1_500 }]);
const fixture = await createAcpHome(model.port);
const directory = fixture.home;
await writeFile(
  join(directory, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
    recentProjects: [fixture.workspace],
  }),
);

/** Dry run only: plays the owner's first Telegram message and reads the code the fake bot sent. */
async function dryRunPairingCode() {
  fakePlatforms.pushTelegram({ chatId: 77, fromId: 5, text: "hi", username: "owner" });
  const sent = await waitFor(
    () => fakePlatforms.sent.find((message) => message.chatId === "77" && /Your Orvlet pairing code is/u.test(message.text)),
    20_000,
    "pairing code from the fake bot",
  );
  return /code is ([A-Z0-9]{3}-[A-Z0-9]{3})/u.exec(sent.text)?.[1] ?? "";
}

/** Dry run only: reads the per-run code from the fake chat once the answer is complete. */
async function dryRunAnswerCode() {
  const sent = await waitFor(() => fakePlatforms.sent.find((message) => message.chatId === "77" && message.text === answer), 60_000, "the full answer in the fake chat");
  return /Code ([A-Z0-9]{6})$/u.exec(sent.text)?.[1] ?? "";
}

let commit = "unknown";
try {
  commit = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
} catch {}

const report = {
  row: 565,
  scope: "Real Electron UI in an isolated profile, the real Telegram Bot API with the owner's bot, and a scripted local model",
  commit,
  startedAt: new Date().toISOString(),
  liveTelegram: !dryRun,
  testApiOverride: dryRun,
  ...(dryRun ? { note: "Loopback dry run of the owner script; not a live Telegram acceptance." } : {}),
  checks: [],
  fakeModelTurns: 0,
  pageErrors: [],
  passed: false,
};
const logs = [];
let app;
let page;
let pid;
let exitedCleanly = false;
const kill = () => {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
};
// The owner has up to 20 minutes for the whole run.
const watchdog = setTimeout(kill, 20 * 60_000);
process.once("exit", kill);

try {
  const env = { ...fixture.env };
  delete env.ORVLET_MESSAGING_CHANNELS_TEST_API_BASE_URL;
  if (dryRun) env.ORVLET_MESSAGING_CHANNELS_TEST_API_BASE_URL = fakePlatforms.base;
  app = await _electron.launch({
    executablePath: require("electron"),
    args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop")],
    env: {
      ...env,
      ORVLET_DESKTOP_HOME_DIR: directory,
      ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet live Telegram ${process.pid}`,
      ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1",
      ORVLET_HOME: join(directory, ".orvlet"),
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 180_000,
  });
  pid = app.process().pid;
  app.process().stdout.on("data", (chunk) => logs.push(String(chunk)));
  app.process().stderr.on("data", (chunk) => logs.push(String(chunk)));
  page = await app.firstWindow();
  page.setDefaultTimeout(30_000);
  page.on("pageerror", (error) => report.pageErrors.push(error.message));
  await page.getByTestId("v4-composer-input").waitFor({ timeout: 180_000 });

  await page.getByTestId("task-settings-button").click();
  await page.getByTestId("settings-section-nav-messagingChannels").click();
  await page.getByTestId("settings-messaging-channels").waitFor();
  await page.getByTestId("settings-messaging-channels-add").click();
  await page.getByTestId("settings-messaging-channels-name").fill("Row 565 live Telegram");
  await page.getByTestId("settings-messaging-channels-token").fill(token);
  await page.getByTestId("settings-messaging-channels-save").click();
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll("[data-testid^='settings-messaging-channel-']")).some((element) =>
      /^settings-messaging-channel-[0-9a-f-]{36}$/iu.test(element.getAttribute("data-testid") ?? ""),
    ),
  );
  const id = await page.locator("[data-testid^='settings-messaging-channel-']").evaluateAll((elements) =>
    elements
      .map((element) => element.getAttribute("data-testid"))
      .find((value) => /^settings-messaging-channel-[0-9a-f-]{36}$/iu.test(value ?? ""))
      ?.slice("settings-messaging-channel-".length),
  );
  assert.ok(id);
  const prefix = `settings-messaging-channel-${id}`;
  const card = page.getByTestId(prefix);
  const enabled = card.getByTestId(`${prefix}-enabled`);
  assert.equal(await enabled.getAttribute("aria-checked"), "false", "a new channel starts disabled");
  await enabled.click();
  await card.getByText(/Connected as /u).waitFor({ timeout: 90_000 });
  const connected = (await card.getByText(/Connected as /u).first().textContent())?.trim() ?? "";
  console.log(`\nOrvlet says: ${connected}`);
  report.checks.push("Settings saved the channel off, then enabled it and connected to api.telegram.org (getMe returned the bot)");

  const project = card.getByTestId(`${prefix}-project`);
  await project.click();
  const options = await page.getByRole("option").allTextContents();
  const projectOption = options.find((value) => value.trim() !== "No default project");
  assert.ok(projectOption, "the isolated project is available in the default-project picker");
  await page.getByRole("option", { name: projectOption, exact: true }).click();
  await project.getByText(projectOption.trim(), { exact: true }).waitFor();

  await card.getByTestId(`${prefix}-pair`).click();
  await card.getByTestId(`${prefix}-pairing`).waitFor();
  console.log("\nSTEP 1. In Telegram, open a direct chat with that bot and send any message (for example: hi).");
  console.log("        The bot answers with \"Your Orvlet pairing code is XXX-XXX\".");
  let paired = false;
  for (let attempt = 1; attempt <= 3 && !paired; attempt += 1) {
    const code = dryRun ? await dryRunPairingCode() : await ask("        Type the pairing code here: ");
    await card.getByTestId(`${prefix}-pairing-code`).fill(code);
    await card.getByTestId(`${prefix}-pairing-confirm`).click();
    paired = await card
      .getByTestId(`${prefix}-pairing`)
      .waitFor({ state: "detached", timeout: 10_000 })
      .then(() => true)
      .catch(() => false);
    if (!paired) console.log("        That code was not accepted. Check it and try again.");
  }
  assert.ok(paired, "the pairing code from the real Telegram chat was accepted");
  await card.getByText("No one yet.").waitFor({ state: "detached", timeout: 10_000 });
  report.checks.push("A real Telegram direct message got a one-time code from the bot; the code typed into Settings paired the sender");

  console.log("\nSTEP 2. The bot should have said \"Paired.\" Now send the bot this message:");
  console.log("        run the Orvlet row 565 live check");
  if (dryRun) fakePlatforms.pushTelegram({ chatId: 77, fromId: 5, text: "run the Orvlet row 565 live check", username: "owner" });
  const turn = await waitFor(() => model.turnRequests[0], 5 * 60_000, "a message from Telegram reaching the Local Host model");
  const serialized = JSON.stringify(turn.messages);
  assert.match(serialized, /Row 565 live Telegram/u, "the task text names the channel");
  assert.match(serialized, /<untrusted-web-content tool=\\?"messaging_channel\\?">/u, "the chat text is wrapped as untrusted content");
  report.fakeModelTurns = model.turnRequests.length;
  report.checks.push("The real Telegram message started a Local Host task as wrapped untrusted content");

  console.log("\nSTEP 3. Wait for the bot's answer in Telegram. It ends with \"Code\" and six characters.");
  let echoed = "";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    echoed = (dryRun ? await dryRunAnswerCode() : await ask("        Type those six characters here: ")).toUpperCase();
    if (echoed === nonce) break;
    console.log("        That does not match. Wait until the answer stops changing, then type the code again.");
  }
  assert.equal(echoed, nonce, "the owner read the streamed answer's code in Telegram");
  const streamedSeen = dryRun
    ? (fakePlatforms.sent.find((message) => message.text === answer)?.edits.length ?? 0) > 0
      ? "y"
      : "n"
    : (await ask("        Did the answer appear first in part and then grow in the same message? [y/n/unsure] ")).toLowerCase();
  report.ownerSawEditInPlace = streamedSeen.startsWith("y") ? "yes" : streamedSeen.startsWith("n") ? "no" : "unsure";
  report.checks.push("The answer reached the owner's Telegram chat; the owner typed back the per-run code it carried");

  const channelFile = await readFile(join(directory, ".orvlet/v2/messaging-channels.json"), "utf8");
  assert.ok(!channelFile.includes(token), "the token is absent from the channel settings file");
  assert.ok(!logs.join("").includes(token), "the token is absent from Electron output");
  report.checks.push("The token stayed out of the persisted channel file and Electron output");

  await card.getByTestId(`${prefix}-remove`).click();
  await card.waitFor({ state: "detached", timeout: 15_000 });
  const afterRemove = await readFile(join(directory, ".orvlet/v2/messaging-channels.json"), "utf8");
  assert.ok(!afterRemove.includes(id), "the removed channel and its sealed token are gone from the store");
  report.checks.push("Remove channel disconnected the bot and deleted its sealed token");

  const child = app.process();
  void app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
  await waitFor(() => child.exitCode !== null || child.signalCode !== null, 30_000, "Electron exit");
  assert.equal(child.exitCode, 0, "Electron exits cleanly");
  exitedCleanly = true;
  pid = undefined;
  app = undefined;
  assert.deepEqual(report.pageErrors, []);
  report.passed = true;
} catch (error) {
  report.failure = String(error?.stack ?? error).split(token).join("[redacted]");
  if (page && !page.isClosed()) {
    const ui = await page.locator("body").innerText().catch(() => "");
    report.failureUi = ui.split(token).join("[redacted]").slice(0, 4_000);
  }
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  if (app) await app.close().catch(() => {});
  if (!exitedCleanly) kill();
  await model.close().catch(() => {});
  await fakePlatforms?.stop().catch(() => {});
  report.finishedAt = new Date().toISOString();
  await mkdir(outDir, { recursive: true });
  const receipt = JSON.stringify(report, null, 2);
  assert.ok(!receipt.includes(token));
  await writeFile(join(outDir, "live-telegram-receipt.json"), receipt);
  // The isolated profile held the (removed) channel and a mock-keychain store; nothing in it is kept.
  await rm(directory, { recursive: true, force: true });
  console.log(`\n${report.passed ? "PASSED" : "FAILED"}. Receipt: ${join(outDir, "live-telegram-receipt.json")}`);
  console.log("You may now revoke the token in @BotFather (/revoke) or delete the bot (/deletebot).");
}
