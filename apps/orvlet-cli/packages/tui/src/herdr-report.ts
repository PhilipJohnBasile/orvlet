// Reports the Orvlet CLI's state to herdr when it runs inside a herdr pane
// (specs/herdr-integration.md, "Reporting into herdr"). herdr sets HERDR_ENV=1, HERDR_SOCKET_PATH and
// HERDR_PANE_ID in its panes. Each change sends one `pane.report_agent` request on a short-lived
// connection; messages are fixed and never carry conversation content. A failed report is dropped and
// never retried. ORVLET_HERDR_REPORT=off turns reporting off. "blocked" means a tool approval is
// waiting; herdr itself turns an idle report into "done" until the pane is viewed.
import { createConnection } from "node:net";

export type HerdrReportState = "working" | "blocked" | "idle";

export interface HerdrReportEnv {
  HERDR_ENV?: string;
  HERDR_SOCKET_PATH?: string;
  HERDR_PANE_ID?: string;
}

const PANE_ID = /^[A-Za-z0-9:_.-]{1,64}$/u;
const TIMEOUT_MS = 2_000;
const MESSAGES: Record<HerdrReportState, string> = {
  working: "Orvlet is working",
  blocked: "Orvlet needs your approval or answer",
  idle: "Orvlet finished the turn",
};

/**
 * The state to report for the TUI's current situation, or null when nothing should be sent (no turn
 * has run yet, so the pane is left to herdr's own detection). Pure.
 */
export function herdrStateForTui(input: { busy: boolean; approvalsWaiting: number; reportedBefore: boolean }): HerdrReportState | null {
  if (input.approvalsWaiting > 0) return "blocked";
  if (input.busy) return "working";
  return input.reportedBefore ? "idle" : null;
}

export interface HerdrReporter {
  report(state: HerdrReportState): void;
  /** On exit: hands the pane's state back to herdr's own detection. */
  release(): void;
}

export type HerdrSend = (socketPath: string, line: string) => void;

/** One request on its own connection; closes on the first answer, an error or after 2 s. */
export const sendHerdrLine: HerdrSend = (socketPath, line) => {
  const socket = createConnection(socketPath);
  const timer = setTimeout(() => socket.destroy(), TIMEOUT_MS);
  timer.unref?.();
  socket.on("error", () => {
    clearTimeout(timer);
    socket.destroy();
  });
  socket.on("data", () => {
    clearTimeout(timer);
    socket.end();
  });
  socket.on("connect", () => socket.write(line));
  socket.unref?.();
};

/** A reporter when this process runs in a herdr pane and reporting is on; otherwise null. */
export function createHerdrReporter(input: {
  env: HerdrReportEnv;
  preference?: "auto" | "off";
  send?: HerdrSend;
}): HerdrReporter | null {
  if (input.preference === "off" || input.env.HERDR_ENV !== "1") return null;
  const socketPath = input.env.HERDR_SOCKET_PATH?.trim();
  const paneId = input.env.HERDR_PANE_ID?.trim();
  if (!socketPath?.startsWith("/") || !paneId || !PANE_ID.test(paneId)) return null;
  const send = input.send ?? sendHerdrLine;
  let current: HerdrReportState | null = null;
  let nextId = 1;
  const request = (method: string, params: Record<string, unknown>) =>
    send(socketPath, `${JSON.stringify({ id: `orvlet_report_${nextId++}`, method, params })}\n`);
  return {
    report(state) {
      if (state === current) return;
      current = state;
      request("pane.report_agent", { pane_id: paneId, source: "orvlet", agent: "orvlet", state, message: MESSAGES[state] });
    },
    release() {
      if (current === null) return;
      current = null;
      request("pane.release_agent", { pane_id: paneId, source: "orvlet", agent: "orvlet" });
    },
  };
}
