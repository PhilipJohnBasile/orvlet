// `orvlet remote pair [--scope <permission>]...` (row 3063, specs/peer-environments.md, "Scoped grants"): opens a remote-control
// pairing session in the running app through the local bridge. Repeated --scope values replace the default grant; with none,
// the client gets every permission and this command says that includes access management.
import { ENVIRONMENT_SCOPES } from "@orvlet/shared/peer-environments";
import { bridgeCall, bridgeErrorMessage, parseBridgeCliArgs, type BridgeCliContext } from "./bridge-cli.js";

export const REMOTE_USAGE = [
  "Usage: orvlet remote pair [--scope <permission>]...   Open a pairing session in the running app",
  "Permissions: " + ENVIRONMENT_SCOPES.join(", "),
  "Without --scope the paired device gets every permission, including access management.",
  "Options: --json, --bridge-file <path>",
  "",
].join("\n");

/** Pulls every `--scope x` / `--scope=x` out of argv; the rest goes on to the shared parser. */
export function extractScopes(argv: readonly string[]): { scopes: string[]; rest: string[]; error?: string } {
  const scopes: string[] = [];
  const rest: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === "--scope") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("-")) return { scopes, rest, error: "--scope needs a permission name." };
      scopes.push(value);
      index += 1;
    } else if (arg.startsWith("--scope=")) scopes.push(arg.slice("--scope=".length));
    else rest.push(arg);
  }
  return { scopes, rest };
}

export async function runRemoteCommand(context: BridgeCliContext): Promise<number> {
  const extracted = extractScopes(context.argv);
  const parsed = parseBridgeCliArgs(extracted.rest);
  const [action, ...args] = parsed.positionals;
  const fail = (message: string, usage = false): number => {
    if (parsed.json) context.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
    else context.stderr.write(`${message}\n${usage ? `\n${REMOTE_USAGE}` : ""}`);
    return 1;
  };
  if (parsed.help || (!action && !parsed.error)) {
    context.stdout.write(REMOTE_USAGE);
    return parsed.help ? 0 : 1;
  }
  if (extracted.error) return fail(extracted.error, true);
  if (parsed.error) return fail(parsed.error, true);
  if (action !== "pair" || args.length > 0) return fail(`Unknown remote command: ${[action, ...args].join(" ")}`, true);
  const unknown = extracted.scopes.filter((scope) => !(ENVIRONMENT_SCOPES as readonly string[]).includes(scope));
  if (unknown.length > 0) return fail(`Unknown permission: ${unknown.join(", ")}.`, true);
  try {
    const result = await bridgeCall(context, parsed, "orvlet remote", "remote.pair", extracted.scopes.length > 0 ? { scopes: [...new Set(extracted.scopes)] } : {});
    if (parsed.json) context.stdout.write(`${JSON.stringify({ ok: true, ...result })}\n`);
    else {
      context.stdout.write(`Pairing code: ${result.code}\nPermissions: ${result.scopes.join(", ")}\n`);
      if (result.includesAccessManagement) context.stdout.write("This grant includes access management (access:read and access:write): the device can manage who else is paired.\n");
      context.stdout.write("Enter the code on the device. It expires; run this command again for a new one.\n");
    }
    return 0;
  } catch (error) {
    return fail(bridgeErrorMessage(error));
  }
}
