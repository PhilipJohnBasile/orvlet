// The runner's crontab line for `orvlet routines tick` (specs/remote-scheduled-routines.md,
// "cron install"): exactly one line marked `# orvlet-routines`; every other line is kept.

import { spawn } from "node:child_process";
import { shQuote } from "@orvlet/adapters/environments";
import { resolveSelfInvocation } from "../self-invocation.js";
import type { RoutinesContextLike } from "./routines-runs.js";
import { withStateLock, type RoutinePaths } from "./routines-store.js";

const CRON_MARKER = "# orvlet-routines";
const EXIT_USAGE = 2;

function line(stream: NodeJS.WritableStream, text: string): void {
  stream.write(text.endsWith("\n") ? text : `${text}\n`);
}

function runCrontab(args: readonly string[], input: string | undefined, env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done, fail) => {
    // `crontab -l` gets no input pipe at all. A crontab that exits before reading its input (Linux
    // cron's `crontab -l` exits at once when there is no crontab; a refused `crontab -` may too)
    // makes the write fail with EPIPE; that is reported by its exit status, never as an unhandled
    // stream error that would end this process and leave cron.lock behind.
    const child = spawn("crontab", [...args], { env, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", (error) => fail(new Error(`Could not run crontab: ${error.message}`)));
    child.on("close", (code) => done({ code, stdout, stderr }));
    if (child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });
}

/** The crontab line that runs `orvlet routines tick` every minute with this CLI's absolute paths. */
export function routinesCronLine(): string {
  return cronLineFor(resolveSelfInvocation());
}

/** The line for a given invocation of the CLI (pure; tested). */
export function cronLineFor(self: { file: string; prefixArgs: readonly string[]; env: Record<string, string> }): string {
  // A crontab entry is one line: a line break would end it and start another (a command of its own).
  const parts = [self.file, ...self.prefixArgs, ...Object.keys(self.env), ...Object.values(self.env)];
  const broken = parts.find((part) => /[\r\n\0]/u.test(part));
  if (broken !== undefined) {
    throw new Error(`Cannot write the crontab line: ${JSON.stringify(broken)} contains a line break.`);
  }
  const badName = Object.keys(self.env).find((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name));
  if (badName !== undefined) throw new Error(`Cannot write the crontab line: ${JSON.stringify(badName)} is not a variable name.`);
  const prefix = Object.entries(self.env).map(([name, value]) => `${name}=${shQuote(value)}`);
  const command = [...prefix, shQuote(self.file), ...self.prefixArgs.map(shQuote), "routines", "tick"].join(" ");
  // cron turns an unescaped % into a newline.
  return `* * * * * ${command.replace(/%/gu, "\\%")} >/dev/null 2>&1 ${CRON_MARKER}`;
}

/** Only a line that ends with the marker is ours; a line that merely mentions it is the user's. */
export function isRoutinesCronLine(entry: string): boolean {
  return entry.trimEnd().endsWith(` ${CRON_MARKER}`);
}

export async function cronCommand(
  context: RoutinesContextLike,
  paths: RoutinePaths,
  args: readonly string[],
): Promise<number> {
  const action = args[0];
  if (action !== "install" && action !== "remove" && action !== "status") {
    line(context.stderr, "Usage: orvlet routines cron install | remove | status");
    return EXIT_USAGE;
  }
  // Read-then-write happens under one lock, so two installs cannot lose each other's changes.
  return await withStateLock(paths, () => updateCrontab(context, action), paths.cronLock);
}

async function updateCrontab(context: RoutinesContextLike, action: "install" | "remove" | "status"): Promise<number> {
  const listed = await runCrontab(["-l"], undefined, context.env);
  // `crontab -l` fails when the user has no crontab yet; that is an empty one.
  const current = listed.code === 0 ? listed.stdout : "";
  if (listed.code !== 0 && !/no crontab/iu.test(listed.stderr)) {
    line(context.stderr, `crontab -l failed: ${listed.stderr.trim()}`);
    return 1;
  }
  const lines = current.split("\n").filter((entry, index, all) => !(index === all.length - 1 && entry === ""));
  const ours = lines.filter(isRoutinesCronLine);
  if (action === "status") {
    line(context.stdout, ours.length > 0 ? `Installed: ${ours[0]}` : "Not installed. Run orvlet routines cron install.");
    return 0;
  }
  const kept = lines.filter((entry) => !isRoutinesCronLine(entry));
  let ourLine = "";
  if (action === "install") {
    try {
      ourLine = routinesCronLine();
    } catch (error) {
      line(context.stderr, (error as Error).message);
      return 1;
    }
  }
  const next = action === "install" ? [...kept, ourLine] : kept;
  const written = await runCrontab(["-"], next.length > 0 ? `${next.join("\n")}\n` : "", context.env);
  if (written.code !== 0) {
    line(context.stderr, `crontab failed: ${written.stderr.trim()}`);
    return 1;
  }
  line(context.stdout, action === "install" ? `Installed: ${ourLine}` : ours.length > 0 ? "Removed the orvlet-routines line." : "There was no orvlet-routines line.");
  return 0;
}
