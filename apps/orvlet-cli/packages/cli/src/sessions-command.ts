// `orvlet sessions <list|get|subagents|rename|tag|fork|delete>` (specs/sdk-host-control.md, row 1774):
// the session catalog for programs. One JSON request on standard input, one JSON result on standard
// output; it opens the session database and nothing else, so no agent, model or ACP connection starts.
import type { RunContext } from "@orvlet/shared-types";
import type { RunDependencies } from "./cli-types.js";
import { loadBootstrapModule } from "./bootstrap-loader.js";
import { prepareCliRuntimeEnv } from "./env.js";
import { CLI_VERSION } from "./cli-version.js";
import { readStdinText } from "./stdin-text.js";

const OPERATIONS = ["list", "get", "subagents", "rename", "tag", "fork", "delete"] as const;
const USAGE = `Usage: orvlet sessions <${OPERATIONS.join("|")}>   (a JSON request object on standard input; the JSON result on standard output)`;

export async function runSessionsCommand(ctx: RunContext, args: readonly string[], deps: RunDependencies): Promise<number> {
  const op = args[0];
  // Row 2769: the human form manages the background sessions of `orvlet serve` by a partial name.
  const manager = await import("./sessions-manager-command.js");
  const isManagerOp = (manager.SESSIONS_MANAGER_OPS as readonly string[]).includes(op ?? "");
  if (isManagerOp && (op !== "list" || args.length > 1 || (ctx.stdin as { isTTY?: boolean }).isTTY === true)) {
    const env = deps.env ?? process.env;
    const rest = args.slice(1).filter((a) => a !== "--text");
    return await manager.runSessionsManagerCommand(op as (typeof manager.SESSIONS_MANAGER_OPS)[number], rest, { stdout: ctx.stdout, stderr: ctx.stderr, env });
  }
  if (op && ["peek", "logs", "attach", "stop", "respawn", "rm"].includes(op)) {
    ctx.stderr.write(manager.SESSIONS_MANAGER_USAGE);
    return 2;
  }
  if (!op || args.length > 1 || !(OPERATIONS as readonly string[]).includes(op)) {
    ctx.stderr.write(`${USAGE}\n`);
    return 1;
  }
  let body: unknown = {};
  try {
    const text = (await readStdinText(ctx.stdin)).trim();
    if (text) body = JSON.parse(text);
  } catch {
    ctx.stderr.write("The request on standard input is not valid JSON.\n");
    return 1;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    ctx.stderr.write("The request on standard input must be a JSON object.\n");
    return 1;
  }
  try {
    const { runSessionCatalogCommand, SessionCatalogError } = await loadBootstrapModule();
    try {
      const result = await runSessionCatalogCommand({
        env: prepareCliRuntimeEnv(deps.env ?? process.env),
        request: { ...body, op },
        version: CLI_VERSION,
      });
      ctx.stdout.write(`${JSON.stringify(result)}\n`);
      return 0;
    } catch (error) {
      if (error instanceof SessionCatalogError) {
        ctx.stdout.write(`${JSON.stringify({ error: { code: error.code, message: error.message } })}\n`);
        return 2;
      }
      throw error;
    }
  } catch (error) {
    ctx.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
