// Drivers for vscode-companion-real-editor.mjs: a scripted OpenAI-compatible provider on 127.0.0.1
// and keyboard/pointer helpers for a real VS Code workbench window (Playwright page).
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

export const textOf = (content) =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => part?.text ?? "").join("\n") : "";
export const bodyText = (body) => (body.messages ?? []).map((message) => textOf(message.content)).join("\n");

export async function until(read, label, timeout = 30_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read();
    if (value) return value;
    await delay(150);
  }
  throw new Error(`Timed out: ${label}`);
}

/**
 * Tool-offering requests consume `script` ({ text } or { toolCall }) and are kept in
 * `turnRequests`; side requests (titles) are answered with `titleFor(body)`.
 */
export async function startScriptedProvider(titleFor) {
  const turnRequests = [];
  const script = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
      const step = offersTools ? (script.shift() ?? { text: "Done." }) : { text: titleFor(body) };
      if (offersTools) turnRequests.push(body);
      const base = { id: "fixture", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
      if (!body.stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: step.text ?? "" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const send = (delta, finish = null) => response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      if (step.toolCall) {
        send({ role: "assistant", tool_calls: [{ index: 0, id: step.toolCall.id, type: "function", function: { name: step.toolCall.name, arguments: JSON.stringify(step.toolCall.arguments) } }] });
        send({}, "tool_calls");
      } else {
        send({ role: "assistant", content: step.text });
        send({}, "stop");
      }
      response.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: server.address().port,
    turnRequests,
    script,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** What a person does in VS Code: command palette, quick picks, input boxes, the editor. */
export function workbenchDriver(code) {
  const statusItem = () => code.locator(".statusbar-item").filter({ hasText: "Orvlet" });
  const quickInputVisible = () => code.locator(".quick-input-widget").first().waitFor({ state: "visible" });
  const row = (text) => code.locator(".quick-input-list .monaco-list-row").filter({ hasText: text }).first();
  return {
    statusItem,
    async status(text) {
      await until(async () => (await statusItem().allInnerTexts()).some((value) => value.includes(text)), `VS Code status ${text}`);
    },
    async runCommand(title) {
      await code.keyboard.press("F1");
      const input = code.locator(".quick-input-widget input.input");
      await input.waitFor();
      await input.fill(`>${title}`);
      await row(title).waitFor();
      await row(title).click();
    },
    async pick(text) {
      await quickInputVisible();
      await row(text).waitFor();
      await row(text).click();
    },
    async answerInput(text) {
      // fill, not typing: keys typed while the input box is still opening are lost.
      const input = code.locator(".quick-input-widget input.input");
      await input.waitFor({ state: "visible" });
      await delay(400);
      await input.fill(text);
      await until(async () => (await input.inputValue()) === text, "input box holds the text");
      await code.keyboard.press("Enter");
    },
    async openInEditor(name) {
      // Quick Open (the same steps as vscode-companion-automated-ui.mjs, which proved them).
      await code.keyboard.press("Meta+P");
      const input = code.locator(".quick-input-widget input.input");
      await input.waitFor();
      await input.fill(name);
      const fileName = name.split("/").pop();
      await until(async () => ((await code.locator(".quick-input-list .monaco-list-row").first().getAttribute("aria-label").catch(() => "")) ?? "").includes(fileName), `Quick Open lists ${fileName}`);
      await code.keyboard.press("Enter");
      await until(async () => ((await code.locator(".tab.active").first().getAttribute("aria-label").catch(() => "")) ?? "").startsWith(fileName), `${fileName} is the active tab`);
      await code.locator(".editor-group-container.active .monaco-editor .view-lines").first().click();
    },
    async selectLine(line) {
      await code.keyboard.press("Control+G");
      const input = code.locator(".quick-input-widget input.input");
      await input.waitFor();
      await input.fill(`:${line}`);
      await code.keyboard.press("Enter");
      await code.keyboard.press("Meta+ArrowLeft");
      await code.keyboard.press("Shift+End");
    },
    async toast(text) {
      const item = code.locator(".notifications-toasts .notification-toast").filter({ hasText: text }).first();
      await item.waitFor({ timeout: 90_000 });
      return item;
    },
    async dismissToasts() {
      await code.keyboard.press("Escape");
    },
  };
}

const exited = (child) => child.exitCode !== null || child.signalCode !== null;

/** Closes a launched Electron application and records how its process ended in `report`. */
export async function closeApplication(name, owner, report) {
  if (!owner) return;
  const child = owner.process();
  await Promise.race([owner.close(), delay(10_000)]).catch((error) => report.cleanupErrors.push(`${name}: ${error.message}`));
  if (!exited(child)) {
    report.cleanupErrors.push(`${name} needed SIGTERM after close`);
    child.kill("SIGTERM");
  }
  await until(() => exited(child), `${name} exit`, 10_000).catch((error) => {
    report.cleanupErrors.push(`${error.message}; SIGKILL`);
    child.kill("SIGKILL");
  });
  await until(() => exited(child), `${name} exit after SIGKILL`, 5_000).catch(() => undefined);
  const entry = report.processes.find((process) => process.pid === child.pid);
  if (entry) Object.assign(entry, { exited: exited(child), exitCode: child.exitCode, signal: child.signalCode });
}
