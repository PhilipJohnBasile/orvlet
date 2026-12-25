// Kills every process this fixture started (the Electron app, its helpers such as the foundation-models helper, renamed-title
// processes: they are all descendants) when the fixture exits for any reason, including a signal. Import it for the side
// effect: `import "./app-tree-guard.mjs";`. A SIGKILL of the fixture itself cannot be caught; the suite wrappers
// (mcp-fixtures-suite.mjs) therefore also snapshot the child's descendants while it runs and kill them afterwards.
import { spawnSync } from "node:child_process";

/** All descendants of `rootPid` (children, grandchildren, ...), from one `ps` snapshot. */
export function descendantsOf(rootPid) {
  const listing = spawnSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" }).stdout ?? "";
  const children = new Map();
  for (const line of listing.split("\n")) {
    const [pid, ppid] = line.trim().split(/\s+/u).map(Number);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const found = [];
  const queue = [rootPid];
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()) ?? []) {
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

export function killDescendants(rootPid = process.pid) {
  for (const pid of descendantsOf(rootPid).reverse()) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

let installed = false;
export function installAppTreeGuard() {
  if (installed) return;
  installed = true;
  process.on("exit", () => killDescendants());
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.on(signal, () => {
      killDescendants();
      process.exit(128 + ({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 })[signal]);
    });
  }
}
installAppTreeGuard();
