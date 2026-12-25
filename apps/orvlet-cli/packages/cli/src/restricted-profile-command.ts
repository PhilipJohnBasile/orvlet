// `orvlet restricted-profile` (specs/restricted-profile.md): view and change the restricted profile
// of this machine and review its exceptions. Light: no agent runtime, provider, storage or network.
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { loadAdministratorRequirements } from "@orvlet/shared/managed-requirements-node";
import {
  RESTRICTED_PROFILE_DEFAULT_EXCEPTION_DAYS,
  RESTRICTED_PROFILE_EXCEPTION_KINDS,
  isRestrictedProfileExceptionExpired,
  restrictedProfileExceptionRisk,
  type RestrictedProfileExceptionKind,
} from "@orvlet/shared/restricted-profile";
import type { RestrictedProfileChangeRequest, RestrictedProfileView } from "@orvlet/shared/restricted-profile-change";
import { changeRestrictedProfile, restrictedProfileView } from "@orvlet/shared/restricted-profile-node";

const USAGE = `Usage:
  orvlet restricted-profile status [--json]
  orvlet restricted-profile on
  orvlet restricted-profile off
  orvlet restricted-profile allow <web|connector|embed> <target> --reason <text> [--days <n>]
  orvlet restricted-profile remove <exception id>
  orvlet restricted-profile review [--json]
  orvlet restricted-profile prune
  orvlet restricted-profile rollback

The restricted profile turns off the agent's routes out of this machine (web tools, browsing,
connectors, embeds, cross-task tools, command network) except for exceptions that expire.
A web or embed target is a domain pattern (example.com, *.example.com); a connector target is an MCP
server name (node_repl, computer-use, apple_data or one of yours). Exceptions last ${RESTRICTED_PROFILE_DEFAULT_EXCEPTION_DAYS} days unless
--days says otherwise (at most 90). rollback restores the version before the last change.
`;

export interface RestrictedProfileCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
}

function describe(view: RestrictedProfileView, review: boolean): string {
  const { state } = view;
  const now = Date.parse(view.now);
  const lines: string[] = [];
  lines.push(
    `Restricted profile: ${state.active ? "on" : "off"}${state.requiredByAdministrator ? " (required by your administrator)" : ""}`,
  );
  if (state.error) lines.push(`  ${state.error} The profile stays on with no exceptions until it is fixed or removed.`);
  lines.push(`File: ${state.filePath}`);
  if (!state.userExceptionsAllowed) lines.push("Your administrator does not allow exceptions; none applies.");
  if (!review) {
    lines.push(state.active ? "Refused now:" : "Refused when on:");
    for (const route of view.routes) lines.push(`  - ${route.label}: ${route.effect}`);
    lines.push("Not covered:");
    for (const line of view.notCovered) lines.push(`  - ${line}`);
  }
  lines.push(`Exceptions (${state.exceptions.length}):`);
  if (state.exceptions.length === 0) lines.push("  (none)");
  for (const exception of state.exceptions) {
    const expired = isRestrictedProfileExceptionExpired(exception, now);
    lines.push(
      `  ${exception.id}  ${exception.kind}  ${exception.target}  ${expired ? "EXPIRED, not applied" : `expires ${exception.expiresAt}`}`,
    );
    lines.push(`    Reason: ${exception.reason} (added ${exception.createdAt})`);
    if (!expired) lines.push(`    ${restrictedProfileExceptionRisk(exception)}`);
  }
  lines.push(`Undo available: ${view.historyLength} earlier version${view.historyLength === 1 ? "" : "s"}.`);
  return `${lines.join("\n")}\n`;
}

export async function runRestrictedProfileCommand(context: RestrictedProfileCommandContext): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...context.argv],
      allowPositionals: true,
      options: {
        json: { type: "boolean" },
        reason: { type: "string" },
        days: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 1;
  }
  const { values, positionals } = parsed;
  const [action, ...rest] = positionals as string[];
  if (values.help || !action) {
    (values.help ? context.stdout : context.stderr).write(USAGE);
    return values.help ? 0 : 1;
  }
  const home = context.env.HOME?.trim() || homedir();
  const administrator = await loadAdministratorRequirements({ env: context.env });
  const options = { home, managed: administrator.requirements?.restrictedProfile ?? null };

  if (action === "status" || action === "review") {
    const view = await restrictedProfileView(options);
    if (values.json) {
      context.stdout.write(`${JSON.stringify(view, null, 2)}\n`);
    } else {
      context.stdout.write(describe(view, action === "review"));
    }
    return 0;
  }

  let request: RestrictedProfileChangeRequest;
  if (action === "on" || action === "off") {
    request = { action: action === "on" ? "enable" : "disable" };
  } else if (action === "remove") {
    if (rest.length !== 1 || !/^rpx-[0-9a-f]{8}$/u.test(rest[0]!)) {
      context.stderr.write("remove needs one exception id (rpx-…); see `orvlet restricted-profile review`.\n");
      return 1;
    }
    request = { action: "remove-exception", id: rest[0]! };
  } else if (action === "prune") {
    request = { action: "remove-expired" };
  } else if (action === "rollback") {
    request = { action: "rollback" };
  } else if (action === "allow") {
    const [kind, target] = rest;
    if (!kind || !target || rest.length !== 2 || !(RESTRICTED_PROFILE_EXCEPTION_KINDS as readonly string[]).includes(kind)) {
      context.stderr.write(`allow needs a kind (${RESTRICTED_PROFILE_EXCEPTION_KINDS.join(", ")}) and one target.\n`);
      return 1;
    }
    const reason = typeof values.reason === "string" ? values.reason.trim() : "";
    if (!reason) {
      context.stderr.write("allow needs --reason <text>: every exception says why it is needed.\n");
      return 1;
    }
    const days = values.days === undefined ? undefined : Number(values.days);
    if (days !== undefined && !(Number.isFinite(days) && days > 0 && days <= 90)) {
      context.stderr.write("--days must be a number from more than 0 to 90.\n");
      return 1;
    }
    request = {
      action: "add-exception",
      kind: kind as RestrictedProfileExceptionKind,
      target,
      reason,
      ...(days !== undefined ? { days } : {}),
    };
  } else {
    context.stderr.write(`Unknown action: ${action}\n${USAGE}`);
    return 1;
  }
  const result = await changeRestrictedProfile(request, options);
  if (!result.ok) {
    context.stderr.write(`${result.error}\n`);
    return 1;
  }
  context.stdout.write(`${result.message}\n`);
  if (request.action === "add-exception") {
    const added = result.state.exceptions.at(-1);
    if (added) context.stdout.write(`${restrictedProfileExceptionRisk(added)}\nExpires ${added.expiresAt}.\n`);
  }
  return 0;
}
