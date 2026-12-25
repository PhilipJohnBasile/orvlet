// Runs one get_app_state request through a Computer Use helper binary against a process id and
// reports its duration, element count and outcome (row 777 / CUA04 diagnosis). The caller owns
// the target process. Never requests a permission: it only reads the current grant first.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export async function probeGetAppState(helperPath, pid, { timeoutMs = 30_000, screenshot = true } = {}) {
  const child = spawn(helperPath, [], { stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  lines.on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.type === "response" && pending.has(message.id)) pending.get(message.id)(message);
  });
  const stderr = [];
  child.stderr.on("data", (chunk) => stderr.push(String(chunk)));
  const request = (id, method, params) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
      pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      child.stdin.write(`${JSON.stringify({ id, method, ...(params ? { params } : {}) })}\n`);
    });
  try {
    const permissions = await request(1, "permissions");
    if (!permissions.result?.accessibility) return { skipped: "Accessibility is not granted; nothing was requested." };
    const started = Date.now();
    const response = await request(2, "getAppState", { app: `pid:${pid}`, screenshot, maxElements: 400 });
    const durationMs = Date.now() - started;
    const phases = stderr.join("").split("\n").filter((line) => line.includes("request=2")).map((line) => line.replace(/^.*\] /u, "")).slice(-12);
    if (response.timedOut) return { durationMs, timedOut: true, phases };
    if (!response.ok) return { durationMs, error: response.error, phases };
    return {
      durationMs,
      elements: response.result.elements.length,
      truncated: response.result.truncated,
      windowTitle: response.result.windowTitle,
      screenshot: Boolean(response.result.screenshot),
      screenshotError: response.result.screenshotError?.code,
      phases,
    };
  } finally {
    child.kill("SIGKILL");
  }
}
