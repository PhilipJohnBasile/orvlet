// Host side of the agent process monitor (specs/process-monitor.md): runs `ps`, attributes processes to
// tasks and terminals, keeps CPU and memory history, and stops one process on request. It signals only a
// process it just listed as task- or terminal-owned, identified by pid and start time.
import { execFile } from "node:child_process";
import {
  buildMonitoredProcesses,
  parsePsSnapshot,
  ProcessHistory,
  selectOwnedProcesses,
  type MonitoredProcess,
} from "@orvlet/shared/process-monitor";

export interface TaskProcessMonitor {
  list(): Promise<MonitoredProcess[]>;
  stop(params: { pid: number; startedAt: string; signal: "SIGTERM" | "SIGKILL" }): Promise<{ stopped: boolean; reason?: string }>;
}

function runPs(): Promise<string> {
  // macOS prints the environment after the command with -E; elsewhere the `e` modifier does.
  const args =
    process.platform === "darwin"
      ? ["-axwwE", "-o", "pid=,ppid=,pcpu=,rss=,lstart=,command="]
      : ["axwwe", "-o", "pid=,ppid=,pcpu=,rss=,lstart=,command="];
  return new Promise((resolve) => {
    execFile("/bin/ps", args, { timeout: 5_000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => resolve(error ? "" : stdout));
  });
}

export function createTaskProcessMonitor(options: {
  terminals: () => Array<{ terminalId: string; shellPid: number }>;
  ps?: () => Promise<string>;
  signal?: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
  ownPid?: number;
}): TaskProcessMonitor {
  const history = new ProcessHistory();
  const ps = options.ps ?? runPs;
  const ownPid = options.ownPid ?? process.pid;
  const signal = options.signal ?? ((pid, name) => process.kill(pid, name));
  return {
    async list() {
      return buildMonitoredProcesses(parsePsSnapshot(await ps()), options.terminals(), ownPid, history);
    },
    async stop({ pid, startedAt, signal: name }) {
      if (!Number.isInteger(pid) || pid <= 1 || pid === ownPid) return { stopped: false, reason: "Not a process this app started." };
      const rows = parsePsSnapshot(await ps());
      const target = selectOwnedProcesses(rows, options.terminals(), ownPid).find(
        ({ row }) => row.pid === pid && row.startedAt === startedAt,
      );
      if (!target) return { stopped: false, reason: "That process is no longer running or is not owned by a task or terminal." };
      try {
        signal(pid, name);
        return { stopped: true };
      } catch (error) {
        return { stopped: false, reason: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}
