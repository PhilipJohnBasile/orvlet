// One real Electron app session for the row 1620 messaging-channel fixture (test-only): launch with
// an isolated home and profile and --use-mock-keychain, quit and relaunch on the same home, kill
// the process group, and the Settings → Messaging channels helpers the fixture drives.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export async function waitFor(checkFn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await checkFn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(100);
  }
}

export const exists = (path) => access(path).then(() => true, () => false);

/** The isolated app environment: home, profile and session under `directory`, English locale. */
export function isolatedAppEnv(base, directory, extra = {}) {
  return {
    ...base,
    ORVLET_DESKTOP_HOME_DIR: directory,
    ORVLET_DESKTOP_USER_DATA_DIR: join(directory, "electron-profile"),
    ORVLET_DESKTOP_SESSION_DATA_DIR: join(directory, "electron-session"),
    ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet row 1620 ${process.pid}`,
    ORVLET_HOME: join(directory, ".orvlet"),
    ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1",
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    ...extra,
  };
}

const CARD_ID = /^settings-messaging-channel-([0-9a-f-]{36})$/iu;

/** `env` is the app environment; `logs` collects stdout/stderr; `pageErrors` collects page errors. */
export function createAppSession({ root, env, logs, pageErrors }) {
  const require = createRequire(join(root, "packages/desktop/package.json"));
  const { _electron } = require("playwright-core");
  const session = { app: undefined, page: undefined, pid: undefined };

  session.kill = () => {
    if (!session.pid) return;
    for (const target of [-session.pid, session.pid]) {
      try {
        process.kill(target, "SIGKILL");
      } catch {
        // gone
      }
    }
  };

  session.launch = async () => {
    const app = await _electron.launch({
      executablePath: require("electron"),
      args: ["--use-mock-keychain", "--disable-gpu", join(root, "packages/desktop")],
      env,
      timeout: 180_000,
    });
    session.app = app;
    session.pid = app.process().pid;
    app.process().stdout.on("data", (chunk) => logs.push(String(chunk)));
    app.process().stderr.on("data", (chunk) => logs.push(String(chunk)));
    const page = await app.firstWindow({ timeout: 180_000 });
    session.page = page;
    page.setDefaultTimeout(30_000);
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.getByTestId("v4-composer-input").waitFor({ timeout: 180_000 });
    return page;
  };

  /** Quits through Electron and waits for the process to exit; returns the exit code. */
  session.quit = async () => {
    const child = session.app.process();
    void session.app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, 30_000, "Electron exit");
    session.pid = undefined;
    session.app = undefined;
    return child.exitCode;
  };

  session.openChannels = async () => {
    const { page } = session;
    await page.getByTestId("task-settings-button").click();
    await page.getByTestId("settings-section-nav-messagingChannels").click();
    await page.getByTestId("settings-messaging-channels").waitFor();
  };

  const cardIds = async () => {
    const values = await session.page
      .locator("[data-testid^='settings-messaging-channel-']")
      .evaluateAll((elements) => elements.map((element) => element.getAttribute("data-testid") ?? ""));
    return values.flatMap((value) => {
      const match = CARD_ID.exec(value);
      return match ? [match[1]] : [];
    });
  };

  session.addChannel = async (label, name, fields = {}) => {
    const { page } = session;
    const before = new Set(await cardIds());
    await page.getByTestId("settings-messaging-channels-add").click();
    await page.getByTestId("settings-messaging-channels-platform").click();
    await page.getByRole("option", { name: label, exact: true }).click();
    await page.getByTestId("settings-messaging-channels-name").fill(name);
    if (fields.token) await page.getByTestId("settings-messaging-channels-token").fill(fields.token);
    if (fields.appToken) await page.getByTestId("settings-messaging-channels-app-token").fill(fields.appToken);
    await page.getByTestId("settings-messaging-channels-save").click();
    const id = await waitFor(async () => (await cardIds()).find((value) => !before.has(value)), 30_000, `${label} card`);
    const card = page.getByTestId(`settings-messaging-channel-${id}`);
    await card.scrollIntoViewIfNeeded();
    return { id, card };
  };

  session.chooseProject = async (card) => {
    const { page } = session;
    await card.getByTestId("settings-messaging-channel-project").click();
    const options = await page.getByRole("option").allTextContents();
    const option = options.find((value) => value.trim() !== "No default project");
    assert.ok(option, "the isolated project is offered");
    await page.getByRole("option", { name: option, exact: true }).click();
    await card.getByTestId("settings-messaging-channel-project").getByText(option.trim(), { exact: true }).waitFor();
    return option.trim();
  };

  return session;
}

/** Reading the Feishu double's cards: JSON, the first element's text, the header, the buttons. */
export function feishuCardView(feishu) {
  const cardJson = (id) => JSON.parse(feishu.state.messages.get(id).content);
  const cardText = (id) => cardJson(id).body.elements[0].content;
  const created = (chatId) => feishu.state.created.filter((entry) => entry.body.receive_id === chatId);
  return {
    cardJson,
    cardText,
    cardTitle: (id) => cardJson(id).header?.title?.content,
    created,
    texts: (chatId) => created(chatId).map((entry) => cardText(entry.id)),
    buttonsOf: (id) => {
      const set = cardJson(id).body.elements.find((element) => element.tag === "column_set");
      return (set?.columns ?? []).map((column) => ({ id: column.elements[0].element_id, value: column.elements[0].behaviors[0].value }));
    },
  };
}

/** The newest user message of a scripted-model request. */
export function newestUserText(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "user") return typeof message.content === "string" ? message.content : JSON.stringify(message.content);
  }
  return "";
}

/** Whether a scripted-model request already carries a tool result. */
export const hasToolResult = (body) => (Array.isArray(body.messages) ? body.messages : []).some((message) => message?.role === "tool");
