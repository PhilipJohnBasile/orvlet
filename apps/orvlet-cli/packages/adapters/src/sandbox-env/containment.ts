// Containment of everything a sandboxed run starts (specs/portable-sandbox-environments.md,
// "Processes a command leaves behind"). A command may detach descendants from its process group and
// session (`setsid`, double fork); they are reparented to launchd and carry nothing `ps` can show
// that links them to the run (macOS `ps -E` does not show other processes' environments). They do
// keep the run's Seatbelt sandbox: the sandbox follows every descendant, and the profile allows
// signals only to processes in the same sandbox instance (`(allow signal (target same-sandbox))`).
//
// So every run starts a small anchor inside its sandbox, next to the command: a POSIX `sh` using
// only builtins, in its own process group, ignoring SIGTERM/SIGHUP/SIGINT, with a request pipe from
// the CLI (fd 4) and a reply pipe (fd 5) the command never receives. `kill -0 <pid>` succeeds in the
// anchor exactly for processes of this run's sandbox, whatever their parent, group or session, so
// the anchor can find, stop and kill them. When the request pipe reaches end of file without a
// `quit` (the CLI died), the anchor sweeps the whole pid range on its own, stops and kills what it
// finds, and exits.
import type { Readable, Writable } from "node:stream";
import { createInterface } from "node:readline";
import { listProcesses, ownLineage, type EnvironmentProcess, type ProcessRow } from "./processes.js";

/** The anchor's request pipe (CLI → anchor) and reply pipe (anchor → CLI) in the sandboxed child. */
export const ANCHOR_REQUEST_FD = 4;
export const ANCHOR_REPLY_FD = 5;

/** argv[0] of the anchor shell; visible in `ps`. */
export const ANCHOR_NAME = "orvlet-sandbox-anchor";

/** Highest pid on macOS (`PID_MAX`); the end-of-file sweep checks every pid up to it. */
const PID_MAX = 99_999;

/**
 * The anchor. Requests are one line: `probe|stop|kill <pid>…` (signal 0, SIGSTOP, SIGKILL to each
 * listed pid that is in this sandbox) answered by `ok <pid>…` (the pids that were), or `quit`.
 */
export const ANCHOR_SCRIPT = [
  "trap '' HUP INT TERM QUIT PIPE",
  "set -f",
  "cd / || exit 70",
  "exec 2>/dev/null",
  "me=$$",
  'echo "ready $me"',
  "while IFS= read -r line; do",
  "  set -- $line",
  '  op=$1; [ $# -gt 0 ] && shift',
  '  case "$op" in',
  "    probe) sig=0 ;;",
  "    stop) sig=STOP ;;",
  "    kill) sig=KILL ;;",
  "    quit) exit 0 ;;",
  '    *) echo "error"; continue ;;',
  "  esac",
  '  out=""',
  '  for p in "$@"; do',
  '    [ "$p" = "$me" ] && continue',
  '    if kill -0 "$p"; then',
  '      [ "$sig" = 0 ] || kill -"$sig" "$p"',
  '      out="$out $p"',
  "    fi",
  "  done",
  '  echo "ok$out"',
  "done",
  "# End of file without quit: the CLI is gone. Stop until a pass finds nothing new, then kill.",
  'seen=" "',
  "while :; do",
  "  new=0; p=2",
  `  while [ $p -le ${PID_MAX} ]; do`,
  "    if [ $p != $me ] && kill -0 $p; then",
  '      case "$seen" in *" $p "*) ;; *) kill -STOP $p; seen="$seen$p "; new=1 ;; esac',
  "    fi",
  "    p=$((p+1))",
  "  done",
  "  [ $new = 0 ] && break",
  "done",
  "for p in $seen; do kill -KILL $p; done",
  "exit 0",
].join("\n");

/**
 * Runs inside the sandbox before the command: starts the anchor in its own process group (`set -m`,
 * so the parent-death watchdog's group kill does not end it before it swept), then closes the
 * anchor's pipes and `exec`s the command.
 */
const LAUNCH_SCRIPT = [
  "set -m",
  `/bin/sh -c "$1" ${ANCHOR_NAME} <&${ANCHOR_REQUEST_FD} >&${ANCHOR_REPLY_FD} ${ANCHOR_REQUEST_FD}<&- ${ANCHOR_REPLY_FD}>&- &`,
  "shift",
  `exec ${ANCHOR_REQUEST_FD}<&- ${ANCHOR_REPLY_FD}>&- "$@"`,
].join("\n");

/** argv that starts the anchor and then the command, both inside the same sandbox. */
export function containedArgv(argv: readonly string[]): string[] {
  return ["/bin/sh", "-c", LAUNCH_SCRIPT, "orvlet-sandbox-env", ANCHOR_SCRIPT, ...argv];
}

export class AnchorUnavailable extends Error {}

/** The CLI side of one anchor: sequential requests over the two pipes. */
export class SandboxAnchor {
  private readonly lines: string[] = [];
  private waiter: ((line: string | undefined) => void) | undefined;
  private closed = false;

  constructor(
    private readonly requests: Writable,
    replies: Readable,
  ) {
    const reader = createInterface({ input: replies });
    reader.on("line", (line) => {
      if (this.waiter) {
        const resolveLine = this.waiter;
        this.waiter = undefined;
        resolveLine(line);
      } else this.lines.push(line);
    });
    reader.on("close", () => {
      this.closed = true;
      this.waiter?.(undefined);
      this.waiter = undefined;
    });
    // A write after the anchor died must not crash the CLI; the next read reports it.
    requests.on("error", () => undefined);
  }

  private next(timeoutMs: number): Promise<string> {
    const queued = this.lines.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.closed) return Promise.reject(new AnchorUnavailable("the containment anchor of this run has ended"));
    return new Promise((resolveLine, reject) => {
      const timer = setTimeout(() => {
        this.waiter = undefined;
        reject(new AnchorUnavailable("the containment anchor of this run did not answer"));
      }, timeoutMs);
      this.waiter = (line) => {
        clearTimeout(timer);
        if (line === undefined) reject(new AnchorUnavailable("the containment anchor of this run has ended"));
        else resolveLine(line);
      };
    });
  }

  /** The anchor's pid once it started. */
  async ready(timeoutMs = 10_000): Promise<number> {
    const line = await this.next(timeoutMs);
    const match = /^ready (\d+)$/u.exec(line);
    if (!match) throw new AnchorUnavailable(`unexpected anchor greeting: ${line.slice(0, 80)}`);
    return Number(match[1]);
  }

  /** Signals each listed pid that is in this run's sandbox; returns those pids. */
  async request(op: "probe" | "stop" | "kill", pids: readonly number[], timeoutMs = 30_000): Promise<number[]> {
    if (this.closed) throw new AnchorUnavailable("the containment anchor of this run has ended");
    this.requests.write(`${op}${pids.map((pid) => ` ${pid}`).join("")}\n`);
    const line = await this.next(timeoutMs);
    if (!line.startsWith("ok")) throw new AnchorUnavailable(`unexpected anchor reply: ${line.slice(0, 80)}`);
    return line
      .slice(2)
      .trim()
      .split(/\s+/u)
      .filter(Boolean)
      .map(Number);
  }

  /** Ends the anchor without its end-of-file sweep. */
  quit(): void {
    if (this.closed) return;
    try {
      this.requests.end("quit\n");
    } catch {
      // Already gone.
    }
  }
}

export interface ContainmentReport {
  /** Processes of the run's sandbox that were stopped and killed after the command ended. */
  killed: number[];
  /** Processes of the run's sandbox still alive after the kill. */
  remaining: EnvironmentProcess[];
}

const MAX_ROUNDS = 40;
const pause = (ms: number) => new Promise((resolvePause) => setTimeout(resolvePause, ms));

function candidates(rows: readonly ProcessRow[], uid: number | null): number[] {
  const excluded = ownLineage(rows);
  return rows.filter((row) => !row.zombie && row.pid > 1 && !excluded.has(row.pid) && (uid === null || row.uid === uid)).map((row) => row.pid);
}

/**
 * Stops every process of the run's sandbox until a listing finds no new one (so a forking process
 * cannot outpace the sweep), kills the stopped set, and reports what is still alive. Throws
 * {@link AnchorUnavailable} when the anchor is gone (for example the command killed it): then
 * nothing can be said about the run's processes.
 */
export async function sweepSandbox(anchor: SandboxAnchor, uid: number | null): Promise<ContainmentReport> {
  const stopped = new Set<number>();
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const hit = await anchor.request("stop", candidates(await listProcesses(), uid));
    const fresh = hit.filter((pid) => !stopped.has(pid));
    for (const pid of fresh) stopped.add(pid);
    if (fresh.length === 0) break;
  }
  if (stopped.size > 0) {
    await anchor.request("kill", [...stopped]);
    await pause(50);
  }
  const rows = await listProcesses();
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const left = await anchor.request("probe", candidates(rows, uid));
  return {
    killed: [...stopped].sort((a, b) => a - b),
    remaining: left.map((pid) => ({ pid, command: byPid.get(pid)?.line.slice(0, 200) ?? "" })),
  };
}
