// `orvlet open [path]` and `orvlet app [path]` (specs/project-theme-cli.md): ask the running Orvlet
// app on this Mac to show the project that contains a folder. `open` launches the app when it is not
// running; `app` never does, opens a new-task draft, and adds the folder as a project only after the
// user confirms. Both go through the local MCP bridge, never start a second engine, and refuse over SSH
// (a folder on this Mac is not a folder of the machine you are logged in to).
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { createInterface } from "node:readline";
import { dirname } from "node:path";
import { McpBridgeClientError, readMcpBridgeFile, resolveMcpBridgeFilePath } from "./mcp-serve/bridge-client.js";
import { bridgeCall, bridgeErrorMessage, canonicalFolder, parseBridgeCliArgs, type BridgeCliContext } from "./bridge-cli.js";

export const OPEN_USAGE = [
  "Usage: orvlet open [path]    Show the project containing the folder in the running Orvlet app",
  "       orvlet app [path]     Start a new task for the folder in the running app",
  "Options: --json, --bridge-file <path>; app also takes --yes (add the folder without asking)",
  "",
  "`open` starts Orvlet when it is not running; `app` does not. Both need Settings → MCP → Use Orvlet from",
  "other apps, and neither works over SSH. `app` asks before adding a folder that is not a project yet.",
  "",
].join("\n");

const LAUNCH_WAIT_MS = 30_000;

export interface OpenCommandContext extends BridgeCliContext {
  /** Replaced in tests: is the Orvlet app process running? */
  isAppRunning?: () => Promise<boolean>;
  /** Replaced in tests: starts the Orvlet app (macOS `open -a`). */
  launchApp?: () => Promise<void>;
  waitMs?: number;
}

const run = (command: string, args: string[]) =>
  new Promise<{ code: number }>((done) => {
    const child = spawn(command, args, { stdio: "ignore" });
    child.on("error", () => done({ code: 127 }));
    child.on("exit", (code) => done({ code: code ?? 1 }));
  });

async function defaultIsAppRunning(env: NodeJS.ProcessEnv): Promise<boolean> {
  return (await run("pgrep", ["-x", env.ORVLET_APP_PROCESS ?? "Orvlet"])).code === 0;
}

async function defaultLaunchApp(env: NodeJS.ProcessEnv): Promise<void> {
  if (process.platform !== "darwin") throw new Error("Start Orvlet yourself; launching it from the command line is only supported on macOS.");
  const code = (await run("open", ["-a", env.ORVLET_APP_PATH ?? "Orvlet"])).code;
  if (code !== 0) throw new Error("Orvlet could not be started. Open it from Applications, then try again.");
}

async function confirm(context: OpenCommandContext, question: string): Promise<boolean> {
  const stdin = context.stdin as (NodeJS.ReadableStream & { isTTY?: boolean }) | undefined;
  if (!stdin?.isTTY) return false;
  context.stderr.write(question);
  const lines = createInterface({ input: stdin });
  try {
    for await (const line of lines) return /^\s*y(es)?\s*$/iu.test(line);
    return false;
  } finally {
    lines.close();
  }
}

export async function runOpenCommand(context: OpenCommandContext, mode: "open" | "app"): Promise<number> {
  const parsed = parseBridgeCliArgs(context.argv, [], mode === "app" ? ["--yes", "-y"] : []);
  if (parsed.help) {
    context.stdout.write(OPEN_USAGE);
    return 0;
  }
  const fail = (message: string): number => {
    if (parsed.json) context.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    else context.stderr.write(`${message}\n`);
    return 1;
  };
  if (parsed.error) return fail(parsed.error);
  if (parsed.positionals.length > 1) return fail(`${mode} takes at most one path.`);
  const env = context.env;
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) {
    return fail(`orvlet ${mode} works on the Mac that runs Orvlet. This is an SSH session, so nothing was opened.`);
  }
  const cwd = context.cwd?.() ?? process.cwd();
  let folder = await canonicalFolder(parsed.positionals[0] ?? ".", cwd);
  const info = await stat(folder).catch(() => null);
  if (!info) return fail(`${parsed.positionals[0] ?? "."} does not exist. Nothing was opened.`);
  if (!info.isDirectory()) folder = dirname(folder);
  const bridgeFile = parsed.bridgeFile ?? resolveMcpBridgeFilePath(env);
  const bridge = { bridgeFile };
  const client = `orvlet ${mode}`;
  let launched = false;
  try {
    // The bridge file proves the app is running with the switch on; without it `open` may start the app.
    await readMcpBridgeFile(bridgeFile).catch(async (error: unknown) => {
      if (!(error instanceof McpBridgeClientError) || error.code !== "not_running") throw error;
      if (mode === "app") throw error;
      if (await (context.isAppRunning ?? (() => defaultIsAppRunning(env)))()) {
        throw new Error("Orvlet is running, but “Use Orvlet from other apps” is off. Turn it on in Settings → MCP, then try again.");
      }
      await (context.launchApp ?? (() => defaultLaunchApp(env)))();
      launched = true;
      const deadline = Date.now() + (context.waitMs ?? LAUNCH_WAIT_MS);
      for (;;) {
        try {
          await readMcpBridgeFile(bridgeFile);
          return;
        } catch {
          if (Date.now() >= deadline) {
            throw new Error("Orvlet started, but its bridge is not available. Turn on “Use Orvlet from other apps” in Settings → MCP, then try again.");
          }
          await new Promise((resolveWait) => setTimeout(resolveWait, 250));
        }
      }
    });
    if (mode === "app") {
      const { workspaces } = await bridgeCall(context, bridge, client, "workspaces.list", {});
      let covered = false;
      for (const entry of workspaces) {
        if (entry.remote || entry.noProject) continue;
        const root = await canonicalFolder(entry.workspace, cwd);
        if (folder === root || folder.startsWith(`${root}/`)) covered = true;
      }
      if (!covered) {
        const yes = parsed.flags.has("yes") || parsed.flags.has("y") || (await confirm(context, `Add ${folder} to Orvlet as a project? [y/N] `));
        if (!yes) return fail(`${folder} is not a project in Orvlet. Nothing was added or opened. Run \`orvlet app --yes\` to add it.`);
        await bridgeCall(context, bridge, client, "projects.add", { path: folder });
      }
    }
    // Right after the app was started its window may not answer yet; wait for it within the same limit, once per second.
    const waitUntil = Date.now() + (launched ? (context.waitMs ?? LAUNCH_WAIT_MS) : 0);
    let result: Awaited<ReturnType<typeof bridgeCall<"projects.open">>>;
    for (;;) {
      try {
        result = await bridgeCall(context, bridge, client, "projects.open", { path: folder, ...(mode === "app" ? { newTask: true } : {}) });
        break;
      } catch (error) {
        if (!launched || Date.now() >= waitUntil || !/No Orvlet window is open|did not answer/u.test(bridgeErrorMessage(error))) throw error;
        await new Promise((resolveWait) => setTimeout(resolveWait, 1000));
      }
    }
    context.stdout.write(
      parsed.json
        ? `${JSON.stringify({ ok: true, id: result.workspace, path: folder, newTask: mode === "app" })}\n`
        : `${mode === "app" ? "Started a new task in" : "Opened"} ${result.workspace} in Orvlet.\n`,
    );
    return 0;
  } catch (error) {
    return fail(bridgeErrorMessage(error));
  }
}
