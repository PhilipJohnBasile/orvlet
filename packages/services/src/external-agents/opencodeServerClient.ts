// OpenCode's existing HTTP server (row 3114; specs/external-agents.md, "OpenCode's existing
// server"). Asynchronous I/O only, one bounded request per endpoint, no retry and no timer. The
// password travels only in the Basic Authorization header for these requests and is never logged.
import {
  OPENCODE_SERVER_DEFAULT_USERNAME,
  OPENCODE_SERVER_MAX_AGENTS,
  OPENCODE_SERVER_MAX_COMMANDS,
  OPENCODE_SERVER_MAX_MODELS,
  OPENCODE_SERVER_MAX_PROVIDERS,
  OPENCODE_SERVER_MAX_SKILLS,
  OPENCODE_SERVER_TIMEOUT_MS,
  classifyOpenCodeServerVersion,
  validateOpenCodeServerUrl,
  type OpenCodeServerAgent,
  type OpenCodeServerCatalog,
  type OpenCodeServerCommand,
  type OpenCodeServerLine,
  type OpenCodeServerModel,
  type OpenCodeServerSkill,
  type OpenCodeVersionGate,
} from "@orvlet/shared/opencode-server";

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

export type OpenCodeServerErrorCode = "url" | "auth" | "version" | "network" | "response" | "route" | "refresh";

export class OpenCodeServerError extends Error {
  constructor(
    readonly code: OpenCodeServerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "OpenCodeServerError";
  }
}

export interface OpenCodeServerProbe {
  /** Normalized origin and path. */
  url: string;
  version: string;
  gate: OpenCodeVersionGate;
}

type FetchResponse = {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  text(): Promise<string>;
  body?: ReadableStream<Uint8Array> | null;
};

export type OpenCodeServerFetch = (url: string, init: {
  method: "GET";
  headers: Record<string, string>;
  redirect: "manual";
  signal: AbortSignal;
}) => Promise<FetchResponse>;

function authHeader(password: string | undefined): Record<string, string> {
  if (!password) return {};
  return {
    authorization: `Basic ${Buffer.from(`${OPENCODE_SERVER_DEFAULT_USERNAME}:${password}`, "utf8").toString("base64")}`,
  };
}

async function readBody(response: FetchResponse): Promise<unknown> {
  const declared = Number(response.headers?.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    throw new OpenCodeServerError("response", "The OpenCode server's reply is too large.");
  }
  let text: string;
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > MAX_RESPONSE_BYTES) {
          await reader.cancel();
          throw new OpenCodeServerError("response", "The OpenCode server's reply is too large.");
        }
        chunks.push(chunk.value);
      }
    } finally { reader.releaseLock(); }
    text = Buffer.concat(chunks).toString("utf8");
  } else text = await response.text();
  if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
    throw new OpenCodeServerError("response", "The OpenCode server's reply is too large.");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new OpenCodeServerError("response", "The OpenCode server did not return JSON.");
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function requestJson(options: {
  url: string;
  path: string;
  password?: string;
  fetchImpl: OpenCodeServerFetch;
  timeoutMs: number;
}): Promise<unknown> {
  const signal = AbortSignal.timeout(options.timeoutMs);
  let response: FetchResponse;
  try {
    response = await options.fetchImpl(`${options.url}${options.path}`, {
      method: "GET",
      headers: { accept: "application/json", ...authHeader(options.password) },
      redirect: "manual",
      signal,
    });
  } catch {
    if (signal.aborted) {
      throw new OpenCodeServerError("network", `The OpenCode server did not answer within ${Math.round(options.timeoutMs / 1000)} s.`);
    }
    throw new OpenCodeServerError("network", "Could not reach the OpenCode server.");
  }
  if (response.status >= 300 && response.status < 400) {
    throw new OpenCodeServerError(
      "network",
      "The OpenCode server redirected the request; redirects are refused so the password stays on the configured host.",
    );
  }
  if (response.status === 401 || response.status === 403) {
    throw new OpenCodeServerError("auth", "The OpenCode server rejected the password. Check the saved password and try again.");
  }
  if (response.status === 404 || response.status === 405) {
    throw new OpenCodeServerError("route", `The OpenCode server has no ${options.path} endpoint.`);
  }
  if (!response.ok) {
    throw new OpenCodeServerError("response", `The OpenCode server answered ${response.status} for ${options.path}.`);
  }
  try { return await readBody(response); }
  catch (error) {
    if (error instanceof OpenCodeServerError) throw error;
    throw new OpenCodeServerError("response", "The OpenCode server reply could not be read.");
  }
}

function baseOf(raw: string): string {
  const check = validateOpenCodeServerUrl(raw);
  if (!check.ok || !check.normalized) throw new OpenCodeServerError("url", check.message);
  return check.normalized;
}

function versionFromHealth(raw: unknown): string | undefined {
  const body = record(raw);
  if (!body || body.healthy !== true) return undefined;
  return stringOf(body.version);
}

function versionFromInfo(raw: unknown): string | undefined {
  return stringOf(record(raw)?.version);
}

/**
 * One version check: `/global/health` (1.x, also present on some 2.x builds) then `/api/info`
 * (2.x). A wrong password is reported before the fallback so a 401 is never mistaken for a route.
 */
export async function probeOpenCodeServer(options: {
  url: string;
  password?: string;
  fetchImpl?: OpenCodeServerFetch;
  timeoutMs?: number;
}): Promise<OpenCodeServerProbe> {
  const url = baseOf(options.url);
  const fetchImpl = options.fetchImpl ?? (fetch as unknown as OpenCodeServerFetch);
  const timeoutMs = options.timeoutMs ?? OPENCODE_SERVER_TIMEOUT_MS;
  let version: string | undefined;
  try {
    version = versionFromHealth(
      await requestJson({ url, path: "/global/health", password: options.password, fetchImpl, timeoutMs }),
    );
    if (!version) {
      throw new OpenCodeServerError("response", "The OpenCode server's health reply has no version.");
    }
  } catch (error) {
    if (!(error instanceof OpenCodeServerError) || error.code !== "route") throw error;
    // Only a missing route permits a different version route; failures are never retried.
    let lastError: unknown = error;
    for (const candidate of [
      { path: "/api/health", read: versionFromHealth },
      { path: "/api/info", read: versionFromInfo },
    ]) {
      try {
        version = candidate.read(
          await requestJson({ url, path: candidate.path, password: options.password, fetchImpl, timeoutMs }),
        );
        if (version) break;
        throw new OpenCodeServerError("version", "The OpenCode server did not report a version; 1.14.19 or later is required.");
      } catch (fallback) {
        if (!(fallback instanceof OpenCodeServerError) || fallback.code !== "route") {
          throw fallback;
        }
        lastError = fallback;
      }
    }
    if (!version) {
      throw lastError instanceof OpenCodeServerError
        ? lastError
        : new OpenCodeServerError("version", "The OpenCode server did not report a version; 1.14.19 or later is required.");
    }
  }
  const gate = classifyOpenCodeServerVersion(version);
  if (!gate.version) throw new OpenCodeServerError("version", gate.message);
  return { url, version: gate.version, gate };
}

function modelName(id: string, raw: unknown): string {
  const body = record(raw);
  return stringOf(body?.name) ?? stringOf(body?.id) ?? id;
}

function modelsFromV1(raw: unknown): { providers: number; models: OpenCodeServerModel[] } {
  const body = record(raw);
  if (!Array.isArray(body?.providers)) throw new OpenCodeServerError("response", "Invalid OpenCode provider catalog.");
  const providers = body.providers;
  const models: OpenCodeServerModel[] = [];
  let keptProviders = 0;
  for (const item of providers) {
    if (keptProviders >= OPENCODE_SERVER_MAX_PROVIDERS) break;
    const provider = record(item);
    const providerId = stringOf(provider?.id);
    if (!providerId) continue;
    keptProviders += 1;
    const providerName = stringOf(provider?.name) ?? providerId;
    const providerModels = record(provider?.models);
    if (!providerModels) continue;
    for (const [id, value] of Object.entries(providerModels)) {
      if (models.length >= OPENCODE_SERVER_MAX_MODELS) break;
      models.push({ providerId, providerName, id, name: modelName(id, value) });
    }
  }
  return { providers: keptProviders, models };
}

function modelsFromV2(raw: unknown, providerNames: Map<string, string>): OpenCodeServerModel[] {
  if (!Array.isArray(raw)) throw new OpenCodeServerError("response", "Invalid OpenCode catalog list.");
  const list = raw;
  const models: OpenCodeServerModel[] = [];
  for (const item of list) {
    if (models.length >= OPENCODE_SERVER_MAX_MODELS) break;
    const body = record(item);
    const providerId = stringOf(body?.providerID);
    const id = stringOf(body?.id);
    if (!providerId || !id) continue;
    models.push({ providerId, providerName: providerNames.get(providerId) ?? providerId, id, name: modelName(id, body) });
  }
  return models;
}

function commandsFrom(raw: unknown): OpenCodeServerCommand[] {
  if (!Array.isArray(raw)) throw new OpenCodeServerError("response", "Invalid OpenCode catalog list.");
  const list = raw;
  const commands: OpenCodeServerCommand[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (commands.length >= OPENCODE_SERVER_MAX_COMMANDS) break;
    const body = record(item);
    const name = stringOf(body?.name);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    commands.push({ name, description: stringOf(body?.description) ?? "" });
  }
  return commands;
}

function skillsFrom(raw: unknown): OpenCodeServerSkill[] {
  if (!Array.isArray(raw)) throw new OpenCodeServerError("response", "Invalid OpenCode catalog list.");
  const list = raw;
  const skills: OpenCodeServerSkill[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (skills.length >= OPENCODE_SERVER_MAX_SKILLS) break;
    const body = record(item);
    const name = stringOf(body?.name) ?? stringOf(body?.id);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    skills.push({ name, description: stringOf(body?.description) ?? "" });
  }
  return skills;
}

function agentsFrom(raw: unknown, line: OpenCodeServerLine): OpenCodeServerAgent[] {
  if (!Array.isArray(raw)) throw new OpenCodeServerError("response", "Invalid OpenCode catalog list.");
  const list = raw;
  const agents: OpenCodeServerAgent[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (agents.length >= OPENCODE_SERVER_MAX_AGENTS) break;
    const body = record(item);
    const id = stringOf(line === "1" ? body?.name : body?.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    agents.push({ id, name: stringOf(body?.name) ?? id, mode: stringOf(body?.mode) ?? "" });
  }
  return agents;
}

/**
 * One explicit catalog refresh. Every endpoint must answer; a partial result is discarded by the
 * caller so the last successful catalog stays in place.
 */
export async function refreshOpenCodeServerCatalog(options: {
  url: string;
  password?: string;
  line: OpenCodeServerLine;
  version: string;
  fetchImpl?: OpenCodeServerFetch;
  timeoutMs?: number;
  now?: () => Date;
}): Promise<OpenCodeServerCatalog> {
  const url = baseOf(options.url);
  const fetchImpl = options.fetchImpl ?? (fetch as unknown as OpenCodeServerFetch);
  const timeoutMs = options.timeoutMs ?? OPENCODE_SERVER_TIMEOUT_MS;
  const get = async (path: string) => {
    const raw = await requestJson({ url, path, password: options.password, fetchImpl, timeoutMs });
    if (options.line === "1") return raw;
    const envelope = record(raw);
    const location = record(envelope?.location);
    if (!location || typeof location.directory !== "string" || !Array.isArray(envelope?.data)) {
      throw new OpenCodeServerError("response", "Invalid OpenCode 2.x catalog envelope.");
    }
    return envelope.data;
  };
  const paths =
    options.line === "2"
      ? { providers: "/api/provider", models: "/api/model", commands: "/api/command", skills: "/api/skill", agents: "/api/agent" }
      : { providers: "/config/providers", models: undefined, commands: "/command", skills: "/skill", agents: "/agent" };
  try {
    if (options.line === "2") {
      const [providersRaw, modelsRaw, commandsRaw, skillsRaw, agentsRaw] = await Promise.all([
        get(paths.providers),
        get(paths.models as string),
        get(paths.commands),
        get(paths.skills),
        get(paths.agents),
      ]);
      const providerNames = new Map<string, string>();
      for (const item of Array.isArray(providersRaw) ? providersRaw : []) {
        const provider = record(item);
        const id = stringOf(provider?.id);
        if (id) providerNames.set(id, stringOf(provider?.name) ?? id);
      }
      const models = modelsFromV2(modelsRaw, providerNames);
      const agents = agentsFrom(agentsRaw, options.line);
      return {
        version: options.version,
        line: "2",
        providers: providerNames.size,
        models,
        commands: commandsFrom(commandsRaw),
        skills: skillsFrom(skillsRaw),
        agents,
        planAgentAvailable: agents.some((agent) => agent.id === "plan"),
        buildAgentAvailable: agents.some((agent) => agent.id === "build"),
        refreshedAt: (options.now ?? (() => new Date()))().toISOString(),
        truncated:
          models.length >= OPENCODE_SERVER_MAX_MODELS ||
          providerNames.size >= OPENCODE_SERVER_MAX_PROVIDERS,
      };
    }
    const [providersRaw, commandsRaw, skillsRaw, agentsRaw] = await Promise.all([
      get(paths.providers),
      get(paths.commands),
      get(paths.skills),
      get(paths.agents),
    ]);
    const v1 = modelsFromV1(providersRaw);
    const agents = agentsFrom(agentsRaw, options.line);
    return {
      version: options.version,
      line: "1",
      providers: v1.providers,
      models: v1.models,
      commands: commandsFrom(commandsRaw),
      skills: skillsFrom(skillsRaw),
      agents,
      planAgentAvailable: agents.some((agent) => agent.id === "plan"),
      buildAgentAvailable: agents.some((agent) => agent.id === "build"),
      refreshedAt: (options.now ?? (() => new Date()))().toISOString(),
      truncated:
        v1.models.length >= OPENCODE_SERVER_MAX_MODELS || v1.providers >= OPENCODE_SERVER_MAX_PROVIDERS,
    };
  } catch (error) {
    if (error instanceof OpenCodeServerError) {
      throw new OpenCodeServerError("refresh", error.message);
    }
    throw new OpenCodeServerError("refresh", error instanceof Error ? error.message : String(error));
  }
}
