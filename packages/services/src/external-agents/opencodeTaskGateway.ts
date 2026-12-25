// One ephemeral connection per runtime/task. Task state and approval decisions remain in the CLI owner.
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { parseOpenCodeServers } from "@orvlet/shared/external-agents";
import { resolveExternalAgentsConfigPath, type ExternalAgentLookupEnv } from "@orvlet/shared/external-agents-node";
import { OPENCODE_TASK_STREAM_LIFETIME_MS, openCodeServerCredentialKey, openCodeTaskRequestSchema, openCodeTaskResponseSchema, type OpenCodeTaskRequest, type OpenCodeTaskResponse, type OpenCodeTaskTarget } from "@orvlet/shared/opencode-server";
import type { ICredentialService } from "../credential/credential.js";
import { probeOpenCodeServer, refreshOpenCodeServerCatalog } from "./opencodeServerClient.js";
import { readOpenCodeServerUsageLimits } from "./opencodeUsageLimits.js";
import { OpenCodeTaskHttp } from "./opencodeTaskHttp.js";

const infoSchema = z.object({ id: z.string().min(1), directory: z.string().optional(), location: z.object({ directory: z.string() }).optional(), permission: z.unknown().optional(), permissions: z.unknown().optional() });
type Connection = { http: OpenCodeTaskHttp; target?: OpenCodeTaskTarget; line: "1" | "2"; url: string; directory: string; scope: string; catalog: NonNullable<OpenCodeTaskResponse["catalog"]>; timer: ReturnType<typeof setTimeout>; permissions: Set<string>; questions: Map<string, unknown>; running: boolean };
const connectionPasswords = new WeakMap<Connection, string | undefined>();
const scopeOf = (r: OpenCodeTaskRequest) => JSON.stringify([r.workspace.workspaceIdentity?.trim() || r.workspace.workspacePath, r.workspace.workspacePath, r.workspace.remoteSessionId ?? null, r.sessionId]);
const unwrap = (line: "1" | "2", raw: unknown) => line === "2" ? z.object({ data: z.unknown() }).parse(raw).data : raw;

export function createOpenCodeTaskGateway(options: { credentials: Pick<ICredentialService, "loadStored" | "load">; env?: ExternalAgentLookupEnv }) {
  const owners = new WeakMap<object, Map<string, Connection>>();
  const closedOwners = new WeakSet<object>();
  const close = (map: Map<string, Connection>, token: string) => { const c = map.get(token); if (c) { clearTimeout(c.timer); c.http.close(); map.delete(token); } };
  const settings = async () => {
    const raw: unknown = JSON.parse(await readFile(resolveExternalAgentsConfigPath(options.env ?? process.env), "utf8"));
    const config = z.object({ opencodeServers: z.unknown() }).parse(raw);
    const value = parseOpenCodeServers(config.opencodeServers).opencode;
    if (!value) throw new Error("No existing OpenCode server is configured on this Host.");
    return value;
  };
  return {
    closeOwner(owner: object) {
      closedOwners.add(owner);
      const map = owners.get(owner); owners.delete(owner);
      if (map) for (const [token, c] of map) {
        if (c.running && c.target) {
          const path = `${c.line === "1" ? "/session" : "/api/session"}/${encodeURIComponent(c.target.sessionID)}/${c.line === "1" ? "abort" : "interrupt"}`;
          void c.http.json(path, {}).catch(() => undefined).finally(() => close(map, token));
        } else close(map, token);
      }
    },
    async request(owner: object, input: OpenCodeTaskRequest): Promise<OpenCodeTaskResponse> {
      if (closedOwners.has(owner)) throw new Error("The OpenCode runtime owner is closed.");
      const r = openCodeTaskRequestSchema.parse(input); const cmd = r.command;
      if (r.workspace.workspaceKey !== (r.workspace.workspaceIdentity?.trim() || r.workspace.workspacePath)) throw new Error("OpenCode workspace identity does not match the runtime.");
      let map = owners.get(owner); if (!map) { map = new Map(); owners.set(owner, map); }
      if (cmd.op === "connect") {
        if (map.size >= 16) throw new Error("Too many active OpenCode connections in this runtime.");
        const configured = await settings();
        if (cmd.url && cmd.url !== configured.url) throw new Error("The selected OpenCode server changed before the first prompt. Restore the original server.");
        const expected = cmd.target;
        if (expected && (expected.url !== configured.url || expected.workspaceKey !== r.workspace.workspaceKey || expected.directory !== r.workspace.workspacePath || expected.remoteSessionId !== r.workspace.remoteSessionId)) throw new Error("The saved OpenCode task target changed. Restore its server and workspace to resume.");
        const key = openCodeServerCredentialKey("opencode", configured.url);
        if (configured.credentialRef && configured.credentialRef !== key) throw new Error("OpenCode credential reference does not match its origin.");
        const password = configured.credentialRef ? await (options.credentials.loadStored ?? options.credentials.load).call(options.credentials, key) : undefined;
        if (configured.credentialRef && !password) throw new Error("The Host cannot read the saved OpenCode password.");
        const probe = await probeOpenCodeServer({ url: configured.url, ...(password ? { password } : {}) });
        if (probe.gate.support === "unsupported" || !probe.gate.line) throw new Error(probe.gate.message);
        if (expected && expected.line !== probe.gate.line) throw new Error("The saved OpenCode protocol line changed.");
        const catalog = await refreshOpenCodeServerCatalog({ url: probe.url, line: probe.gate.line, version: probe.version, ...(password ? { password } : {}) });
        if (closedOwners.has(owner) || owners.get(owner) !== map) throw new Error("The OpenCode runtime owner changed before connection admission.");
        const http = new OpenCodeTaskHttp(probe.url, password ?? undefined, r.workspace.workspacePath);
        const token = randomUUID();
        const timer = setTimeout(() => {
          // Expire the live reader first so every pending next settles; interrupt uses its own bounded request.
          if (c.running && c.target) {
            const stop = new OpenCodeTaskHttp(c.url, password ?? undefined, r.workspace.workspacePath);
            void stop.json(`${c.line === "1" ? "/session" : "/api/session"}/${encodeURIComponent(c.target.sessionID)}/${c.line === "1" ? "abort" : "interrupt"}`, {}).catch(() => undefined).finally(() => stop.close());
          }
          close(map!, token);
        }, OPENCODE_TASK_STREAM_LIFETIME_MS); timer.unref();
        const c: Connection = { http, line: probe.gate.line, url: probe.url, directory: r.workspace.workspacePath, scope: scopeOf(r), catalog, timer, permissions: new Set(), questions: new Map(), running: false, ...(expected ? { target: expected } : {}) };
        connectionPasswords.set(c, password ?? undefined);
        map.set(token, c);
        const usageLimits = probe.gate.line === "2"
          ? await readOpenCodeServerUsageLimits({ url: probe.url, directory: r.workspace.workspacePath, ...(password ? { password } : {}) }).catch(() => undefined)
          : undefined;
        return openCodeTaskResponseSchema.parse({ token, catalog, ...(usageLimits ? { usageLimits } : {}) });
      }
      const c = map.get(cmd.token);
      if (!c || c.scope !== scopeOf(r)) throw new Error("OpenCode transport is closed or belongs to another task/workspace.");
      const root = c.line === "1" ? "/session" : "/api/session";
      const session = () => { if (!c.target) throw new Error("OpenCode session is not ready."); return `${root}/${encodeURIComponent(c.target.sessionID)}`; };
      try {
        if (cmd.op === "close") { close(map, cmd.token); return {}; }
        if (cmd.op === "cancel") {
          if (c.target && c.running) await c.http.json(`${session()}/${c.line === "1" ? "abort" : "interrupt"}`, {});
          close(map, cmd.token); return {};
        }
        if ((await settings()).url !== c.url) throw new Error("The configured OpenCode server changed during this task.");
        if (cmd.op === "prepare") {
          if (!c.catalog.agents.some(a => a.id === cmd.agent && (a.mode === "primary" || a.mode === "all")) || !c.catalog.models.some(m => m.providerId === cmd.model.providerID && m.id === cmd.model.modelID)) throw new Error("The selected OpenCode model or primary agent was not declared by this server.");
          preparedOptions.set(c, { agent: cmd.agent, model: cmd.model });
          const ask = c.line === "1" ? [{ permission: "*", pattern: "*", action: "ask" }] : [{ action: "*", resource: "*", effect: "ask" }];
          if (c.target) {
            const active = z.record(z.string(), z.unknown()).parse(unwrap(c.line, await c.http.json(c.line === "1" ? "/session/status" : "/api/session/active")));
            const status = active[c.target.sessionID];
            if (status && (c.line === "2" || z.object({ type: z.string() }).parse(status).type !== "idle")) throw new Error("OpenCode session is already executing. Stop it explicitly before resuming here.");
          }
          const raw = c.target
            ? await c.http.json(session())
            : await c.http.json(root, c.line === "1" ? { permission: ask } : { agent: cmd.agent, model: cmd.model, location: { directory: r.workspace.workspacePath }, permissions: ask });
          const info = infoSchema.parse(unwrap(c.line, raw));
          if ((info.directory ?? info.location?.directory) !== r.workspace.workspacePath || (c.target && info.id !== c.target.sessionID)) throw new Error("OpenCode session belongs to a different directory or session.");
          // A resumed session must retain the ask-all rules we installed. Never overwrite another client's policy.
          const policy = c.line === "1"
            ? z.array(z.object({ permission: z.literal("*"), pattern: z.literal("*"), action: z.literal("ask") }).strict()).length(1).safeParse(info.permission)
            : z.array(z.object({ action: z.literal("*"), resource: z.literal("*"), effect: z.literal("ask") }).strict()).length(1).safeParse(info.permissions);
          if (!policy.success) throw new Error("OpenCode session does not retain the required ask-all tool policy.");
          if (c.line === "2" && c.target) {
            await c.http.json(`${session()}/agent`, { agent: cmd.agent });
            await c.http.json(`${session()}/model`, { model: cmd.model });
          }
          c.target = { url: c.url, line: c.line, sessionID: info.id, workspaceKey: r.workspace.workspaceKey, directory: r.workspace.workspacePath, ...(r.workspace.remoteSessionId ? { remoteSessionId: r.workspace.remoteSessionId } : {}) };
          await c.http.subscribe(c.line);
          // Initial connected frame is a subscription barrier before prompt admission.
          const first = z.object({ type: z.literal("server.connected") }).parse(await c.http.next());
          void first;
          return { target: c.target };
        }
        if (cmd.op === "prompt") {
          if (c.running) throw new Error("OpenCode already has an admitted prompt on this connection.");
          c.running = true;
          if (c.line === "1") {
            // Model/agent choices are sent with each 1.x prompt, not silently set as server defaults.
            const prepared = preparedOptions.get(c);
            if (!prepared) throw new Error("OpenCode options were not prepared.");
            await c.http.json(`${session()}/prompt_async`, { messageID: cmd.messageID, agent: prepared.agent, model: prepared.model, parts: [{ type: "text", text: cmd.text }] });
          } else await c.http.json(`${session()}/prompt`, { id: cmd.messageID, text: cmd.text });
          return {};
        }
        if (cmd.op === "next") {
          const event = await c.http.next();
          const wire = z.object({ type: z.string(), properties: z.record(z.string(), z.unknown()).optional(), data: z.record(z.string(), z.unknown()).optional() }).parse(event);
          const data = wire.type === "form.created" ? z.object({ form: z.record(z.string(), z.unknown()) }).parse(wire.data).form : c.line === "1" ? wire.properties : wire.data;
          if (data && data.sessionID === c.target?.sessionID && typeof data.id === "string") {
            if (wire.type === "permission.asked") c.permissions.add(data.id);
            if (wire.type === "question.asked" || wire.type === "form.created") c.questions.set(data.id, data);
          }
          return { event };
        }
        if (cmd.op === "permission") {
          if (!c.permissions.delete(cmd.requestID)) throw new Error("OpenCode permission is stale or belongs to another session.");
          await c.http.json(c.line === "1" ? `/permission/${encodeURIComponent(cmd.requestID)}/reply` : `${session()}/permission/${encodeURIComponent(cmd.requestID)}/reply`, c.line === "1" ? { reply: cmd.answer } : { decision: cmd.answer });
          return {};
        }
        if (cmd.op === "answerQuestion") {
          const question = c.questions.get(cmd.requestID);
          if (!question) throw new Error("OpenCode question is stale or belongs to another session.");
          c.questions.delete(cmd.requestID);
          let body: unknown = { answer: cmd.content };
          if (c.line === "1") {
            const q = z.object({ questions: z.array(z.unknown()) }).parse(question);
            if (Object.keys(cmd.content).some(k => !/^q[0-9]+$/u.test(k)) || Object.keys(cmd.content).length !== q.questions.length) throw new Error("OpenCode question answer does not match the pending questions.");
            body = { answers: q.questions.map((_, i) => { const value = cmd.content[`q${i}`]; return z.array(z.string()).parse(Array.isArray(value) ? value : [value]); }) };
          }
          await c.http.json(c.line === "1" ? `/question/${encodeURIComponent(cmd.requestID)}/reply` : `${session()}/form/${encodeURIComponent(cmd.requestID)}/reply`, body);
          return {};
        }
        if (cmd.op === "rejectQuestion") {
          if (!c.questions.delete(cmd.requestID)) throw new Error("OpenCode question is stale or belongs to another session.");
          await c.http.json(c.line === "1" ? `/question/${encodeURIComponent(cmd.requestID)}/reject` : `${session()}/form/${encodeURIComponent(cmd.requestID)}`, c.line === "1" ? {} : undefined, c.line === "1" ? "POST" : "DELETE");
          return {};
        }
        if (cmd.op === "usageLimits") {
          if (c.line !== "2") {
            return { usageLimits: { available: false, reason: "unsupported", checkedAt: new Date().toISOString(), windows: [] } };
          }
          const pwd = connectionPasswords.get(c);
          const usageLimits = await readOpenCodeServerUsageLimits({ url: c.url, directory: c.directory, ...(pwd ? { password: pwd } : {}) }).catch(() => undefined);
          return usageLimits ? { usageLimits } : {};
        }
        return {};
      } catch (error) {
        if (c.running && c.target) await c.http.json(`${session()}/${c.line === "1" ? "abort" : "interrupt"}`, {}).catch(() => undefined);
        close(map, cmd.token); throw error;
      }
    },
  };
}
const preparedOptions = new WeakMap<Connection, { agent: string; model: { providerID: string; modelID: string } }>();
