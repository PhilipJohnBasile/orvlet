import { ORVLET_APPLICATION_RUN_ID_ENV, parseApplicationRunId } from "./application-run.js";
import { ORVLET_DYNAMIC_WORKFLOW_MODE_ENV, normalizeDynamicWorkflowMode } from "./dynamic-workflow-feature.js";
import { ORVLET_APP_VERSION_ENV } from "./env.js";
import {
  ORVLET_DESKTOP_CONTEXT_PROMPT_ENABLED_ENV,
  ORVLET_REMOTE_HTTP_PROXY_ENV_KEY,
  ORVLET_REMOTE_NO_PROXY_ENV_KEY,
  ORVLET_REMOTE_RUNTIME_NETWORK_AUTHORITY_ENV_KEY,
} from "./runtimeEnv.js";

/**
 * Non-secret runtime environment keys that a connecting desktop Host may refresh on a running
 * keeper via `orvlet-hello-ack.runtimeEnv` (specs/ssh-remote-workspaces.md).
 */
export const HELLO_ACK_RUNTIME_ENV_KEYS = [
  "ORVLET_ENV",
  ORVLET_DESKTOP_CONTEXT_PROMPT_ENABLED_ENV,
  ORVLET_DYNAMIC_WORKFLOW_MODE_ENV,
  ORVLET_APPLICATION_RUN_ID_ENV,
  ORVLET_APP_VERSION_ENV,
  ORVLET_REMOTE_RUNTIME_NETWORK_AUTHORITY_ENV_KEY,
  ORVLET_REMOTE_HTTP_PROXY_ENV_KEY,
  ORVLET_REMOTE_NO_PROXY_ENV_KEY,
] as const;

export type HelloAckRuntimeEnvKey = (typeof HELLO_ACK_RUNTIME_ENV_KEYS)[number];
export type HelloAckRuntimeEnv = Partial<Record<HelloAckRuntimeEnvKey, string>>;

const HELLO_ACK_RUNTIME_ENV_KEY_SET = new Set<string>(HELLO_ACK_RUNTIME_ENV_KEYS);

/**
 * Filters a candidate runtime environment map down to valid allowlisted non-secret keys.
 * Empty string values are preserved for keys that support explicit clearing when refreshing a keeper.
 */
export function sanitizeHelloAckRuntimeEnv(
  raw: Record<string, string | undefined> | undefined,
): HelloAckRuntimeEnv {
  if (!raw) return {};
  const sanitized: HelloAckRuntimeEnv = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!HELLO_ACK_RUNTIME_ENV_KEY_SET.has(key) || typeof value !== "string") continue;
    const trimmed = value.trim();
    switch (key as HelloAckRuntimeEnvKey) {
      case "ORVLET_ENV":
        if (trimmed === "" || trimmed.length <= 64) sanitized.ORVLET_ENV = trimmed;
        break;
      case ORVLET_DESKTOP_CONTEXT_PROMPT_ENABLED_ENV:
        if (trimmed === "" || trimmed === "0" || trimmed === "1") {
          sanitized[ORVLET_DESKTOP_CONTEXT_PROMPT_ENABLED_ENV] = trimmed;
        }
        break;
      case ORVLET_DYNAMIC_WORKFLOW_MODE_ENV: {
        if (trimmed === "") {
          sanitized[ORVLET_DYNAMIC_WORKFLOW_MODE_ENV] = "";
        } else {
          const mode = normalizeDynamicWorkflowMode(trimmed);
          if (mode) sanitized[ORVLET_DYNAMIC_WORKFLOW_MODE_ENV] = mode;
        }
        break;
      }
      case ORVLET_APPLICATION_RUN_ID_ENV: {
        if (trimmed === "") {
          sanitized[ORVLET_APPLICATION_RUN_ID_ENV] = "";
        } else {
          const runId = parseApplicationRunId(trimmed);
          if (runId) sanitized[ORVLET_APPLICATION_RUN_ID_ENV] = runId;
        }
        break;
      }
      case ORVLET_APP_VERSION_ENV:
        if (trimmed.length > 0 && trimmed.length <= 128) sanitized[ORVLET_APP_VERSION_ENV] = trimmed;
        break;
      case ORVLET_REMOTE_RUNTIME_NETWORK_AUTHORITY_ENV_KEY:
        if (trimmed === "" || trimmed === "0" || trimmed === "1") {
          sanitized[ORVLET_REMOTE_RUNTIME_NETWORK_AUTHORITY_ENV_KEY] = trimmed;
        }
        break;
      case ORVLET_REMOTE_HTTP_PROXY_ENV_KEY:
        if (trimmed.length <= 2048) sanitized[ORVLET_REMOTE_HTTP_PROXY_ENV_KEY] = trimmed;
        break;
      case ORVLET_REMOTE_NO_PROXY_ENV_KEY:
        if (trimmed.length <= 4096) sanitized[ORVLET_REMOTE_NO_PROXY_ENV_KEY] = trimmed;
        break;
    }
  }
  return sanitized;
}

export interface HelloMessage {
  type: "orvlet-hello";
  version: string;
  platform: string;
  arch: string;
  pid: number;
  /** Present when the server runs as a keeper (specs/ssh-remote-workspaces.md). */
  keeper?: {
    key: string;
    /** True when an earlier client attached to this process before (the process kept running). */
    resumed: boolean;
    startedAt: number;
    detachedMs?: number;
  };
}

export interface HelloAckMessage {
  type: "orvlet-hello-ack";
  version: string;
  clientId: string;
  /** Allowlisted non-secret runtime environment values refreshed on keeper attach. */
  runtimeEnv?: HelloAckRuntimeEnv;
}
