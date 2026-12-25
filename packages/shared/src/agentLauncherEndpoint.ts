import { z } from "zod";
import {
  agentLauncherProtocolSchema,
  agentLauncherTargetIdSchema,
  type AgentLauncherProtocol,
} from "./agentLauncherCatalog.js";

const externalAgentLauncherEndpointSchema = z.object({
  baseUrl: z.string().trim().min(1).max(2048),
  protocol: agentLauncherProtocolSchema,
});

const orvletEngineAgentLauncherEndpointSchema = z.object({
  source: z.literal("orvlet-engine"),
  protocol: agentLauncherProtocolSchema,
});

export const agentLauncherEndpointSchema = z.union([
  externalAgentLauncherEndpointSchema,
  orvletEngineAgentLauncherEndpointSchema,
]);

export type AgentLauncherEndpoint = z.infer<typeof agentLauncherEndpointSchema>;
export type ExternalAgentLauncherEndpoint = z.infer<typeof externalAgentLauncherEndpointSchema>;
export type OrvletEngineAgentLauncherEndpoint = z.infer<typeof orvletEngineAgentLauncherEndpointSchema>;

export function isOrvletEngineAgentLauncherEndpoint(
  endpoint: AgentLauncherEndpoint,
): endpoint is OrvletEngineAgentLauncherEndpoint {
  return "source" in endpoint && endpoint.source === "orvlet-engine";
}

// Printable characters only: a model id ends up in argv, environment values and config files.
export const agentLauncherModelSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((value) => ![...value].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f), "The model id contains control characters.")
  // A model id is passed as a flag value; one that looks like an option is refused.
  .refine((value) => !value.startsWith("-"), "The model id must not start with '-'.");

export const agentLauncherRequestSchema = z.object({
  targetId: agentLauncherTargetIdSchema,
  endpoint: agentLauncherEndpointSchema,
  model: agentLauncherModelSchema,
  /** A context the user pinned for this launch; Claude Code is never raised past it (row 3081). */
  contextTokens: z.number().int().min(512).max(1_048_576).optional(),
});

export type AgentLauncherRequest = z.infer<typeof agentLauncherRequestSchema>;

export interface NormalizedAgentLauncherEndpoint {
  /** The URL without a trailing slash, e.g. `http://127.0.0.1:11434/v1`. */
  base: string;
  /** Scheme, host and port. */
  origin: string;
  /** Path without a trailing slash (may be empty). */
  path: string;
  protocol: AgentLauncherProtocol;
}

/**
 * Validates an endpoint. `isLocalNetworkUrl` is the provider rule for "this Mac or the local
 * network" (injected so that this module stays free of provider dependencies).
 */
export function normalizeAgentLauncherEndpoint(
  endpoint: ExternalAgentLauncherEndpoint,
  isLocalNetworkUrl: (url: string) => boolean,
): NormalizedAgentLauncherEndpoint {
  let url: URL;
  try {
    url = new URL(endpoint.baseUrl.trim());
  } catch {
    throw new Error("The endpoint is not a valid URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("The endpoint must be an http or https URL.");
  }
  if (url.username || url.password) throw new Error("The endpoint URL must not contain a user name or password.");
  if (url.search || url.hash) throw new Error("The endpoint URL must not contain a query or fragment.");
  if (!isLocalNetworkUrl(url.toString())) {
    throw new Error("Agent launchers only use a model on this Mac or the local network.");
  }
  const path = url.pathname.replace(/\/+$/, "");
  return { base: `${url.origin}${path}`, origin: url.origin, path, protocol: endpoint.protocol };
}
