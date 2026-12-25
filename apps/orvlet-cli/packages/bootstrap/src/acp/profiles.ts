// Main-agent and permission profiles of ACP sessions (specs/acp.md, "Profiles"). Resolved with the
// same helpers as a desktop task: a requested profile is checked once on create and kept as the
// session's snapshot; a loaded or resumed session applies its snapshots (fail closed when a snapshot
// exists but cannot be read). ACP has no confirmation step, so a widening permission profile is refused.
import type { MainAgentProfileSnapshot } from "@orvlet/shared/agent-profiles";
import { MainAgentProfileNotFoundError } from "@orvlet/core";
import {
  establishSessionAgentProfile,
  resolveAgentProfileStorageRoot,
} from "../orvlet-protocol/session-agent-profile.js";
import {
  PermissionProfileRefusedError,
  establishSessionPermissionProfile,
  sessionPermissionProfileRuntimeConfig,
} from "../orvlet-protocol/session-permission-profile.js";
import { resolveTemporarySessionStorageRoot } from "../orvlet-protocol/temporary-sessions.js";
import { AcpError, AcpErrorCode } from "./protocol.js";

export interface ResolvedAcpSessionProfiles {
  mainAgentProfile: MainAgentProfileSnapshot | null;
  runtimeConfig: Partial<ReturnType<typeof sessionPermissionProfileRuntimeConfig>>;
}

export async function resolveAcpSessionProfiles(input: {
  env: NodeJS.ProcessEnv;
  sessionId: string;
  resume: boolean;
  workingDirectory: string;
  requested: AcpSessionProfiles;
}): Promise<ResolvedAcpSessionProfiles> {
  const cliStorageRoot = resolveTemporarySessionStorageRoot(input.env);
  try {
    const mainAgentProfile = await establishSessionAgentProfile({
      cliStorageRoot,
      storageRoot: resolveAgentProfileStorageRoot(input.env),
      sessionId: input.sessionId,
      requestedId: input.resume ? undefined : input.requested.agentProfile,
      resume: input.resume,
      workingDirectory: input.workingDirectory,
    });
    const permissionProfile = await establishSessionPermissionProfile({
      cliStorageRoot,
      sessionId: input.sessionId,
      request:
        !input.resume && input.requested.permissionProfile
          ? { id: input.requested.permissionProfile }
          : undefined,
      resume: input.resume,
      scope: { workspaceRoot: input.workingDirectory },
      env: input.env,
    });
    return {
      mainAgentProfile,
      runtimeConfig: permissionProfile ? sessionPermissionProfileRuntimeConfig(permissionProfile) : {},
    };
  } catch (error) {
    if (error instanceof PermissionProfileRefusedError || error instanceof MainAgentProfileNotFoundError)
      throw new AcpError(AcpErrorCode.InvalidParams, error.message);
    throw error;
  }
}

export interface AcpSessionProfiles {
  agentProfile?: string;
  permissionProfile?: string;
}

/** Reads `_meta.orvlet.agentProfile` / `permissionProfile`; anything else in `_meta` is ignored. */
export function acpSessionProfiles(
  meta: Record<string, unknown> | null | undefined,
): AcpSessionProfiles {
  const orvlet = meta?.orvlet;
  if (orvlet === undefined || orvlet === null) return {};
  if (typeof orvlet !== "object" || Array.isArray(orvlet))
    throw new AcpError(AcpErrorCode.InvalidParams, "_meta.orvlet must be an object.");
  const record = orvlet as Record<string, unknown>;
  const read = (key: "agentProfile" | "permissionProfile") => {
    const value = record[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string" || !/^[A-Za-z0-9:._-]{1,128}$/u.test(value))
      throw new AcpError(AcpErrorCode.InvalidParams, `_meta.orvlet.${key} must be a profile id.`);
    return value;
  };
  const agentProfile = read("agentProfile");
  const permissionProfile = read("permissionProfile");
  return {
    ...(agentProfile ? { agentProfile } : {}),
    ...(permissionProfile ? { permissionProfile } : {}),
  };
}
