// Hand-off of an approved inherited MCP server to a task (specs/config-inheritance.md, "Safety").
// `${VAR}` and `${VAR:-default}` are expanded here, from the owning Host's environment, and only
// here: discovery and the settings page never see the values.

import type { OrvletAgentMcpServer } from "@orvlet/shared";
import { INHERITED_MCP_VARIABLE_REFERENCE } from "@orvlet/shared/config-inheritance";
import type { RawInheritedMcpServer } from "./discoveryOther.js";

const REFERENCE = INHERITED_MCP_VARIABLE_REFERENCE;

class MissingVariableError extends Error {}

function expandValue(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(REFERENCE, (_match, name: string, fallback: string | undefined) => {
    const resolved = env[name];
    if (resolved !== undefined && resolved !== "") return resolved;
    if (fallback !== undefined) return fallback;
    throw new MissingVariableError(name);
  });
}

function expandRecord(record: Record<string, string>, env: NodeJS.ProcessEnv): Array<{ name: string; value: string }> {
  return Object.entries(record).map(([name, value]) => ({ name, value: expandValue(value, env) }));
}

export function expandInheritedMcpServer(
  name: string,
  raw: RawInheritedMcpServer,
  env: NodeJS.ProcessEnv,
): { ok: true; server: OrvletAgentMcpServer } | { ok: false } {
  try {
    if (raw.transport === "stdio") {
      return {
        ok: true,
        server: {
          name,
          command: expandValue(raw.command, env),
          args: raw.args.map((arg) => expandValue(arg, env)),
          env: expandRecord(raw.env, env),
        },
      };
    }
    return {
      ok: true,
      server: {
        name,
        type: raw.transport,
        url: expandValue(raw.url, env),
        headers: expandRecord(raw.headers, env),
      },
    };
  } catch (error) {
    if (error instanceof MissingVariableError) return { ok: false };
    throw error;
  }
}
