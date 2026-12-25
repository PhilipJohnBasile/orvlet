import { appendFile, readdir, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";

export const C_FAKE_AGENT = String.raw`#define _DARWIN_C_SOURCE 1
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static void emit(const char *text) {
  size_t left = strlen(text);
  const char *next = text;
  while (left > 0) {
    ssize_t written = write(STDOUT_FILENO, next, left);
    if (written <= 0) return;
    next += written;
    left -= (size_t)written;
  }
}

static void pause_ms(long milliseconds) {
  struct timespec delay = { milliseconds / 1000, (milliseconds % 1000) * 1000000 };
  nanosleep(&delay, NULL);
}

static int is_command(const char *line, const char *command) {
  size_t length = strlen(command);
  return strncmp(line, command, length) == 0 &&
         (line[length] == '\n' || line[length] == '\r' || line[length] == '\0');
}

static void show_working(void) {
  emit("\033[2J\033[H");
  emit("\033]0;⠐ Claude Code\007");
  emit("ORVLET_FAKE_HERD_STATUS_ONLY\r\n");
  emit("> resolve the fixture status check\r\n");
  emit("✻ Thinking… (3s · esc to interrupt)\r\n");
}

int main(void) {
  const char *home = getenv("HOME");
  if (home == NULL) return 2;
  char pid_path[4096];
  int path_length = snprintf(pid_path, sizeof(pid_path), "%s/fake-herd-agent.pid", home);
  if (path_length <= 0 || (size_t)path_length >= sizeof(pid_path)) return 3;
  int pid_fd = open(pid_path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
  if (pid_fd < 0) return 4;
  char pid_text[64];
  int pid_length = snprintf(pid_text, sizeof(pid_text), "%ld\n", (long)getpid());
  if (pid_length <= 0 || write(pid_fd, pid_text, (size_t)pid_length) != pid_length) return 5;
  close(pid_fd);

  show_working();
  char input[128];
  while (fgets(input, sizeof(input), stdin) != NULL) {
    if (is_command(input, "generic9")) {
      emit("\033]9;Orvlet: this generic notification is not a status.\007");
    } else if (is_command(input, "approval9")) {
      emit("\033]9;Orvlet: approval ");
      pause_ms(40);
      emit("needed.\007");
    } else if (is_command(input, "approval99")) {
      emit("\033]99;i=fixture:p=body;Orvlet: approval ");
      pause_ms(40);
      emit("needed.\007");
    } else if (is_command(input, "refresh")) {
      show_working();
    } else if (is_command(input, "generic777")) {
      emit("\033]777;set-title;Orvlet;Orvlet: the turn ");
      pause_ms(40);
      emit("finished.\007");
    } else if (is_command(input, "finish777")) {
      emit("\033[2J\033[H");
      emit("\033]0;Claude Code\007");
      emit("Session complete.\r\n❯ \r\n");
      pause_ms(40);
      emit("\033]777;notify;Orvlet;Orvlet: the turn ");
      pause_ms(40);
      emit("finished.\007");
    } else if (is_command(input, "stop")) {
      return 0;
    }
  }
  return 0;
}
`;

export function delay(milliseconds) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function createReceiptRecorder(output, report, getApiToken) {
  function redact(value) {
    const token = getApiToken();
    return token ? String(value).replaceAll(token, "[redacted]") : String(value);
  }

  async function persistReport() {
    await writeFile(join(output, "run.json"), redact(JSON.stringify(report, null, 2)));
  }

  async function logCheck(kind, details = {}) {
    const entry = {
      at: new Date().toISOString(),
      phase: report.phase,
      kind,
      ...details,
    };
    await appendFile(join(output, "checks.log"), `${redact(JSON.stringify(entry))}\n`);
  }

  return {
    persistReport,
    logCheck,
    async phase(name) {
      report.phase = name;
      await persistReport();
      await logCheck("phase", { name });
    },
    async check(name, details = {}) {
      report.checks.push({ name, ...details });
      await persistReport();
      await logCheck("check", { name, ...details });
    },
  };
}

export async function configureFixtureHome(fixture, fakeBin) {
  fixture.env.PATH = `${fakeBin}:/usr/bin:/bin:/usr/sbin:/sbin`;
  fixture.env.ZDOTDIR = fixture.home;
  fixture.env.SHELL = "/bin/zsh";
  fixture.env.TMPDIR = "/private/tmp";
  fixture.env.LANG = "en_US.UTF-8";
  fixture.env.LC_ALL = "en_US.UTF-8";
  delete fixture.env.ORVLET_HERD_SOCKET;
  delete fixture.env.ORVLET_HERD_PANE_ID;
  const startup = [
    `export PATH="${fixture.env.PATH}"`,
    "PROMPT='orvlet-fixture %% '",
    "PS1='orvlet-fixture %% '",
    "",
  ].join("\n");
  await writeFile(join(fixture.home, ".zshrc"), startup);
  await writeFile(join(fixture.home, ".zprofile"), startup);
  await writeFile(
    join(fixture.home, ".orvlet", "v2", "setting.json"),
    JSON.stringify({
      chromiumHardwareAcceleration: false,
      computerUseEnabled: false,
      browserUseChromeEnabled: false,
      companionPetEnabled: false,
      settingsSyncFirstRunPromptHandled: true,
      lastWorkspaceSession: [
        { kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" },
      ],
      recentProjects: [fixture.workspace],
    }),
  );
}

export async function waitForUiStatus(page, waitFor, expected, label, timeoutMs = 25_000) {
  await waitFor(
    async () => {
      const chip = page.getByTestId("side-pane-tab-agent-status").first();
      return (await chip.textContent().catch(() => ""))?.trim() === expected;
    },
    label,
    timeoutMs,
  );
}

export { collectRendererDiagnostics } from "./herd-status-macos-diagnostics.mjs";

export async function sendFakeCommand(api, paneId, command) {
  const reply = await api.request("pane.send_text", {
    pane_id: paneId,
    text: `${command}\n`,
  });
  resultOf(reply, "pane.send_text");
}

export async function findHerdSocketFile(herdFolder, waitFor) {
  return waitFor(
    async () => {
      const entries = await readdir(herdFolder).catch(() => []);
      const tokenName = entries.find((name) => name.endsWith(".token"));
      if (!tokenName) return false;
      return {
        tokenPath: join(herdFolder, tokenName),
        socketPath: join(herdFolder, tokenName.replace(/\.token$/u, ".sock")),
      };
    },
    "fixture Herd socket token file",
    15_000,
  );
}

export function createHerdClient(socketPath, token) {
  const socket = createConnection(socketPath);
  const pending = new Map();
  const events = [];
  let buffer = "";
  let nextId = 0;
  let socketError = null;

  socket.on("error", (error) => {
    socketError = error;
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`Herd socket connection failed (${error.code ?? "error"})`));
      pending.delete(id);
    }
  });
  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        socketError = new Error("Herd socket returned a malformed frame");
        continue;
      }
      if (message.id !== undefined && pending.has(String(message.id))) {
        const entry = pending.get(String(message.id));
        clearTimeout(entry.timer);
        pending.delete(String(message.id));
        entry.resolve(message);
      } else if (message.event === "pane.agent_status_changed") {
        events.push({
          event: message.event,
          data: {
            pane_id: message.data?.pane_id,
            agent: message.data?.agent,
            agent_status: message.data?.agent_status,
          },
        });
      }
    }
  });

  function request(method, params = {}, timeoutMs = 10_000) {
    if (socketError)
      return Promise.reject(new Error(`Herd socket unavailable (${socketError.code ?? "error"})`));
    const id = `fixture-${++nextId}`;
    return new Promise((resolveResponse, rejectResponse) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectResponse(new Error(`Herd socket timed out waiting for ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve: resolveResponse, reject: rejectResponse, timer });
      socket.write(`${JSON.stringify({ id, method, params })}\n`, (error) => {
        if (!error) return;
        clearTimeout(timer);
        pending.delete(id);
        rejectResponse(new Error(`Herd socket write failed for ${method}`));
      });
    });
  }

  return {
    socket,
    events,
    async connect() {
      await new Promise((resolveConnect, rejectConnect) => {
        const timeout = setTimeout(() => {
          socket.off("connect", onConnect);
          socket.off("error", onError);
          rejectConnect(new Error("Timed out connecting to the fixture Herd socket"));
        }, 10_000);
        const onConnect = () => {
          clearTimeout(timeout);
          socket.off("error", onError);
          resolveConnect();
        };
        const onError = (error) => {
          clearTimeout(timeout);
          socket.off("connect", onConnect);
          rejectConnect(
            new Error(`Fixture Herd socket connection failed (${error.code ?? "error"})`),
          );
        };
        socket.once("connect", onConnect);
        socket.once("error", onError);
      });
      const hello = await request("hello", { token });
      if (hello.error || !hello.result) {
        throw new Error(
          `Herd socket authentication failed (${hello.error?.code ?? "invalid response"})`,
        );
      }
    },
    request,
    close() {
      socket.destroy();
      for (const entry of pending.values()) clearTimeout(entry.timer);
      pending.clear();
    },
  };
}

export function resultOf(reply, method) {
  if (reply.error) throw new Error(`${method} failed (${reply.error.code ?? "error"})`);
  if (!reply.result || typeof reply.result !== "object")
    throw new Error(`${method} returned no result`);
  return reply.result;
}

export async function statusSnapshot(api, paneId) {
  const paneResult = resultOf(await api.request("pane.list"), "pane.list");
  const agentResult = resultOf(await api.request("agent.list"), "agent.list");
  const pane = paneResult.panes?.find((entry) => entry.pane_id === paneId);
  const agent = agentResult.agents?.find((entry) => entry.pane_id === paneId);
  return { pane: pane?.agent_status ?? null, agent: agent?.agent_status ?? null };
}

export async function waitForApiStatus(api, paneId, expected, label, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await statusSnapshot(api, paneId);
    if (last.pane === expected && last.agent === expected) return last;
    await delay(200);
  }
  throw new Error(
    `Timed out waiting for ${label}; last pane/agent statuses were ${JSON.stringify(last)}`,
  );
}

export async function waitForFixtureAgentPane(api, workspacePath, marker, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = resultOf(await api.request("agent.list"), "agent.list");
    const candidates = (result.agents ?? []).filter(
      (entry) => entry.agent === "claude" && entry.cwd === workspacePath,
    );
    if (candidates.length === 1) {
      const pane = candidates[0];
      const read = resultOf(
        await api.request("pane.read", { pane_id: pane.pane_id, lines: 100 }),
        "pane.read",
      );
      if (
        pane.agent_status === "working" &&
        typeof read.read?.text === "string" &&
        read.read.text.includes(marker)
      ) {
        return { paneId: pane.pane_id, terminalId: pane.terminal_id };
      }
    }
    await delay(200);
  }
  throw new Error(
    "agent.list and pane.read did not identify the unique fixture Claude pane as Working",
  );
}

export async function waitForStatusEvent(
  api,
  paneId,
  expected,
  startIndex,
  label,
  onGap,
  timeoutMs = 8_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const event = api.events
      .slice(startIndex)
      .find((entry) => entry.data?.pane_id === paneId && entry.data?.agent_status === expected);
    if (event) return event;
    await delay(100);
  }
  if (onGap) await onGap(label);
  return null;
}

export function createStatusEventWaiter(getApi, report, logCheck) {
  return (expected, startIndex, label) =>
    waitForStatusEvent(getApi(), report.paneId, expected, startIndex, label, async () => {
      report.eventFailures.push(`${label}: missing pane.agent_status_changed(${expected}) event`);
      await logCheck("event-gap", { expected, label });
    });
}
