// Observe the actual Electron child's pipes before Playwright has connected to Main.
// Only counts and content digests leave the disposable profile.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { createInterface } from "node:readline";

export function rpcFailure(text) {
  return /\brpc\b.*\b(?:fail|failure|failed|error|timeout|rejected)\b|\bRpcError\b/iu.test(text);
}

export function watchElectronStartup() {
  let errors = [];
  let child;
  const counts = { stdout: 0, stderr: 0, rpc: 0, stdoutLines: 0, stderrLines: 0 };
  function observe({ process: candidate }) {
    candidate.once("spawn", () => {
      if (!/(?:^|[/\\])(?:electron|orvlet)(?:\.exe)?$/i.test(candidate.spawnfile)) return;
      child = candidate;
      for (const stream of ["stdout", "stderr"]) {
        if (!child[stream]) continue;
        createInterface({ input: child[stream], crlfDelay: Infinity }).on("line", line => {
          counts[stream + "Lines"]++;
          const rpc = rpcFailure(line);
          if (!rpc && !/\b(?:UncaughtException|UnhandledPromiseRejection|MaxListenersExceededWarning|uncaught exception|unhandled rejection|FATAL)\b|\[(?:main|host|renderer)\].*\bERROR\b/iu.test(line)) return;
          counts[stream]++;
          if (rpc) counts.rpc++;
          const digest = createHash("sha256").update(line).digest("hex");
          errors.push(stream + (rpc ? " RPC failure " : " process error ") + digest);
        });
      }
    });
  }
  subscribe("child_process", observe);
  return {
    attach(app, report) {
      unsubscribe("child_process", observe);
      if (!child || child.pid !== app.process().pid || !child.stdout || !child.stderr)
        throw Error("Electron startup streams unavailable for the launched application");
      report.startupDiagnostics = counts;
      report.errors.push(...errors);
      // Continue observing the pipes alongside Playwright's console events.
      errors = report.errors;
    },
  };
}

// The console omits severity for Main and forwarded Host lines. The isolated file keeps it,
// including records emitted before Playwright can attach a console listener.
export async function verifyLedgerMainLog(report, pid) {
  const dir = join(report.home, ".orvlet", "v2", "logs");
  const counts = report.fileDiagnostics = { records: 0, errors: 0, rpc: 0 };
  for (const name of await readdir(dir)) {
    if (!/^\d{4}-\d{2}-\d{2}\.log$/u.test(name)) continue;
    const contents = await readFile(join(dir, name), "utf8");
    for (const line of contents.split("\n")) {
      const record = /^\[[^\]]+\] \[(debug|info|warn|error)\] \[pid:(\d+)\] \[[^\]]+\] (.*)$/u.exec(line);
      if (!record || Number(record[2]) !== pid) continue;
      counts.records++;
      const rpc = rpcFailure(record[3]);
      if (record[1] !== "error" && !rpc) continue;
      if (rpc) counts.rpc++;
      if (record[1] === "error") counts.errors++;
      report.errors.push("Desktop log failure " + createHash("sha256").update(line).digest("hex"));
    }
  }
  if (counts.records === 0) throw new Error("No structured log lines for the launched desktop process");
}
