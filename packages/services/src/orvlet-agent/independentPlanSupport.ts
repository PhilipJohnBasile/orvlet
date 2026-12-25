import { orvletProtocolMethods, orvletRuntimeCapabilitiesSchema } from "@orvlet/shared";
import type { OrvletProtocolClient } from "./orvletProtocolClient.js";

const checks = new WeakMap<object, Promise<void>>();

/** Host updates are not remote CLI updates; an old CLI will discard Plan fields, so the execution end must be confirmed before sending. */
export function ensureIndependentPlanSupport(
  client: Pick<OrvletProtocolClient, "request">,
): Promise<void> {
  const cached = checks.get(client);
  if (cached) return cached;
  const check = client
    .request(orvletProtocolMethods.runtimeCapabilities, {}, orvletRuntimeCapabilitiesSchema)
    .then((result) => {
      if (result.independentPlanState !== true) throw new Error("proto.independentPlanUnsupported");
    })
    .catch((cause: unknown) => {
      checks.delete(client);
      throw new Error("proto.independentPlanUnsupported", { cause });
    });
  checks.set(client, check);
  return check;
}

const temporaryChecks = new WeakMap<object, Promise<void>>();

/**
 * Temporary chats (specs/temporary-chat.md) must never reach an agent that would drop the flag and
 * keep the chat as an ordinary task: the executing CLI has to advertise `temporarySessions`.
 */
export function ensureTemporarySessionSupport(
  client: Pick<OrvletProtocolClient, "request">,
): Promise<void> {
  const cached = temporaryChecks.get(client);
  if (cached) return cached;
  const check = client
    .request(orvletProtocolMethods.runtimeCapabilities, {}, orvletRuntimeCapabilitiesSchema)
    .then((result) => {
      if (result.temporarySessions !== true) throw new Error("proto.temporarySessionsUnsupported");
    })
    .catch((cause: unknown) => {
      temporaryChecks.delete(client);
      throw new Error("proto.temporarySessionsUnsupported", { cause });
    });
  temporaryChecks.set(client, check);
  return check;
}

const externalAgentChecks = new WeakMap<object, Promise<void>>();

/**
 * External agents (specs/external-agents.md) must never reach an agent runtime that would drop the
 * choice and run the task with the built-in agent: the executing CLI has to advertise `externalAgents`.
 */
export function ensureExternalAgentSupport(client: Pick<OrvletProtocolClient, "request">): Promise<void> {
  const cached = externalAgentChecks.get(client);
  if (cached) return cached;
  const check = client
    .request(orvletProtocolMethods.runtimeCapabilities, {}, orvletRuntimeCapabilitiesSchema)
    .then((result) => {
      if (result.externalAgents !== true) throw new Error("proto.externalAgentsUnsupported");
    })
    .catch((cause: unknown) => {
      externalAgentChecks.delete(client);
      throw new Error("proto.externalAgentsUnsupported", { cause });
    });
  externalAgentChecks.set(client, check);
  return check;
}

const agentProfileChecks = new WeakMap<object, Promise<void>>();

/**
 * Main-agent profiles (specs/agent-profiles.md) only restrict, so a profile must never reach an agent
 * runtime that would drop it and run the task unrestricted: the CLI has to advertise `agentProfiles`.
 */
export function ensureAgentProfileSupport(client: Pick<OrvletProtocolClient, "request">): Promise<void> {
  const cached = agentProfileChecks.get(client);
  if (cached) return cached;
  const check = client
    .request(orvletProtocolMethods.runtimeCapabilities, {}, orvletRuntimeCapabilitiesSchema)
    .then((result) => {
      if (result.agentProfiles !== true) throw new Error("proto.agentProfilesUnsupported");
    })
    .catch((cause: unknown) => {
      agentProfileChecks.delete(client);
      throw new Error("proto.agentProfilesUnsupported", { cause });
    });
  agentProfileChecks.set(client, check);
  return check;
}

const permissionProfileChecks = new WeakMap<object, Promise<void>>();

/**
 * Permission profiles (specs/permission-profiles.md): an agent runtime that does not know the field
 * would drop it and run the task with the project's settings instead of the user's choice, so the
 * CLI has to advertise `permissionProfiles`.
 */
export function ensurePermissionProfileSupport(client: Pick<OrvletProtocolClient, "request">): Promise<void> {
  const cached = permissionProfileChecks.get(client);
  if (cached) return cached;
  const check = client
    .request(orvletProtocolMethods.runtimeCapabilities, {}, orvletRuntimeCapabilitiesSchema)
    .then((result) => {
      if (result.permissionProfiles !== true) throw new Error("proto.permissionProfilesUnsupported");
    })
    .catch((cause: unknown) => {
      permissionProfileChecks.delete(client);
      throw new Error("proto.permissionProfilesUnsupported", { cause });
    });
  permissionProfileChecks.set(client, check);
  return check;
}
