// Starts the hardware buddy helper (specs/ble-hardware-buddy.md) as a child of Main with piped
// stdio. The helper exits when its stdin closes, so it never outlives Main.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { BuddyProcess } from "./desktopBleBuddy.js";

export function spawnBuddyProcess(path: string): BuddyProcess {
  const child = spawn(path, [], { stdio: ["pipe", "pipe", "ignore"] });
  const lines = createInterface({ input: child.stdout });
  child.stdin.on("error", () => undefined);
  return {
    write: (line) => {
      if (!child.stdin.destroyed) child.stdin.write(`${line}\n`);
    },
    onLine: (listener) => lines.on("line", listener),
    onExit: (listener) => child.on("exit", (code) => listener(code)),
    kill: () => {
      child.stdin.end();
      child.kill();
    },
  };
}
