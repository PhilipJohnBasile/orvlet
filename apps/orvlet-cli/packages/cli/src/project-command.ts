// `orvlet project add | list | rename | remove` (specs/project-theme-cli.md): the app's list of
// projects, changed in the running app through the local MCP bridge. Nothing here touches a folder's
// files or any task history; a project is only added to or forgotten from the app's own list.
import { MCP_BRIDGE_PROJECT_NAME_MAX } from "@orvlet/shared/mcp-bridge";
import {
  bridgeCall,
  bridgeErrorMessage,
  canonicalFolder,
  parseBridgeCliArgs,
  resolveProjectArg,
  type BridgeCliContext,
} from "./bridge-cli.js";

export const PROJECT_USAGE = [
  "Usage: orvlet project add <path>              Register a folder as a project; prints its id",
  "       orvlet project list                    List the projects in the running app",
  "       orvlet project rename <id|path> <name> Set the display name (empty restores the folder name)",
  "       orvlet project remove <id|path>        Forget a project; files and task history stay",
  "Options: --json, --bridge-file <path>",
  "",
  "Talks to the running Orvlet app through Settings → MCP → Use Orvlet from other apps. An id is the",
  "workspace key shown by `project list`. Unknown ids exit 1.",
  "",
].join("\n");

export async function runProjectCommand(context: BridgeCliContext): Promise<number> {
  const parsed = parseBridgeCliArgs(context.argv);
  const [action, ...args] = parsed.positionals;
  if (parsed.help || (parsed.error === undefined && !action)) {
    context.stdout.write(PROJECT_USAGE);
    return parsed.help ? 0 : 1;
  }
  const fail = (message: string, usage = false): number => {
    if (parsed.json) context.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    else context.stderr.write(`${message}\n${usage ? `\n${PROJECT_USAGE}` : ""}`);
    return 1;
  };
  if (parsed.error) return fail(parsed.error, true);
  const cwd = context.cwd?.() ?? process.cwd();
  const arity: Record<string, number> = { add: 1, list: 0, rename: 2, remove: 1 };
  if (!action || arity[action] === undefined) return fail(`Unknown project command: ${action ?? ""}`, true);
  if (args.length !== arity[action]) return fail(`project ${action} takes ${arity[action]} argument${arity[action] === 1 ? "" : "s"}.`, true);
  const print = (value: Record<string, unknown>, text: string) =>
    context.stdout.write(parsed.json ? `${JSON.stringify({ ok: true, ...value })}\n` : `${text}\n`);
  try {
    if (action === "add") {
      const path = await canonicalFolder(args[0] as string, cwd);
      const result = await bridgeCall(context, parsed, "orvlet project", "projects.add", { path });
      print({ id: result.workspace, name: result.name, added: result.added }, result.workspace);
      return 0;
    }
    if (action === "list") {
      const { workspaces } = await bridgeCall(context, parsed, "orvlet project", "workspaces.list", {});
      const projects = workspaces.filter((entry) => !entry.noProject);
      print({ projects }, projects.map((entry) => `${entry.workspace}\t${entry.name}${entry.remote ? "\t(remote)" : ""}`).join("\n"));
      return 0;
    }
    const target = await resolveProjectArg(context, parsed, "orvlet project", args[0] as string, cwd);
    if (!target) return fail(`Unknown project: ${args[0]}. Run \`orvlet project list\` for the ids.`);
    if (action === "rename") {
      const name = (args[1] as string).trim();
      if (name.length > MCP_BRIDGE_PROJECT_NAME_MAX) return fail(`The name is longer than ${MCP_BRIDGE_PROJECT_NAME_MAX} characters.`);
      const result = await bridgeCall(context, parsed, "orvlet project", "projects.rename", { workspace: target.workspace, name });
      print({ id: result.workspace, name: result.name }, `Renamed ${result.workspace} to ${result.name}.`);
      return 0;
    }
    const result = await bridgeCall(context, parsed, "orvlet project", "projects.remove", { workspace: target.workspace });
    print({ id: result.workspace, removed: true }, `Removed ${result.workspace} from Orvlet. Its files and task history are untouched.`);
    return 0;
  } catch (error) {
    return fail(bridgeErrorMessage(error));
  }
}
