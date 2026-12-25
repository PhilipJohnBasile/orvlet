// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { randomBytes } from "node:crypto";
import type { ExternalAgentPort, ExternalAgentTurnHandlers, ExternalAgentUpdate } from "@orvlet/contracts";
import type { OrvletMcpAppCallToolResult, OrvletMcpAppReadResourceResult } from "@orvlet/shared";
import { z } from "zod";
import { asRecord } from "./acp-wire.js";
import {
  createAcpMcpAppsTransport, ExternalAgentMcpAppsForwarder,
  extractExternalAgentMcpAppDeclaration,
} from "./mcpAppsForwarding.js";

type DuringActivity = <T>(operation: Promise<T>) => Promise<T>;
type Owner = NonNullable<ExternalAgentPort["mcpApps"]>;
type Connection = Parameters<typeof createAcpMcpAppsTransport>[0];
const reply = z.object({
  content: z.array(z.record(z.string(), z.unknown())).max(256),
  structuredContent: z.unknown().optional(), isError: z.boolean().optional(),
});
const MAX_RESULT_BYTES = 240 * 1024;
const unavailable = () => Error("This external app is unavailable. Open a new result from the connected agent.");

/** One native ACP session, never a process-wide registry or an instruction to start a peer. */
export class AcpMcpAppOwner implements Owner {
  readonly workspaceKey: string;
  private readonly forwarder: ExternalAgentMcpAppsForwarder;
  private readonly opened = new Set<string>();
  private readonly lifetime = new AbortController();
  private readonly live: () => boolean;

  constructor(
    connection: Connection, sessionId: string, workspacePath: string, externalAgentId: string,
    current: () => boolean, private readonly during: DuringActivity = operation => operation,
    workspaceIdentity?: string,
  ) {
    const normalizedIdentity = workspaceIdentity?.trim() || undefined;
    this.workspaceKey = normalizedIdentity ?? workspacePath;
    const transport = createAcpMcpAppsTransport(connection);
    this.live = () => !this.lifetime.signal.aborted && current() && transport.isAlive();
    this.forwarder = new ExternalAgentMcpAppsForwarder({
      workspacePath,
      ...(normalizedIdentity ? { workspaceIdentity: normalizedIdentity } : {}),
      externalAgentId, sessionId, transport: { ...transport, isAlive: this.live },
    });
  }

  originKeyFor(externalAppId: string): string | null {
    return this.forwarder.originKeyFor(externalAppId);
  }

  bind(update: ExternalAgentUpdate): ExternalAgentUpdate {
    if (update.type !== "tool_call" || update.toolCall.status !== "completed" || !this.live()) return update;
    const call = update.toolCall;
    const declaration = extractExternalAgentMcpAppDeclaration(call);
    if (!declaration) return update;
    const meta = { ...asRecord(asRecord(call.rawOutput)._meta), ...call.meta };
    const server = asRecord(meta.ui).server ?? meta.mcpServer ?? meta.server ?? asRecord(call.rawInput).server;
    // Require an explicit, exact server declaration even when the tool title names a server.
    if (server !== declaration.serverName) return update;
    const externalAppId = "acp_" + randomBytes(16).toString("hex");
    const bound = this.forwarder.registerFromToolCall({ ...call, id: externalAppId });
    if (!bound) return update;
    const retained = new Set(this.forwarder.listDeclarations().map((app) => app.toolCallId));
    for (const id of this.opened) if (!retained.has(id)) this.opened.delete(id);
    return {
      ...update,
      toolCall: {
        ...call,
        externalApp: {
          externalAppId, serverName: bound.serverName, toolName: bound.toolName, appResourceUri: bound.resourceUri,
          ...(bound.structuredContentJson ? { appStructuredContentJson: bound.structuredContentJson } : {}),
        },
      },
    };
  }

  private requireApp(id: string, server: string) {
    const app = this.forwarder.listDeclarations().find((entry) => entry.toolCallId === id);
    if (!this.live() || !app || app.serverName !== server) throw unavailable();
    return app;
  }

  async readResource({ externalAppId: id, serverName, uri }: Parameters<Owner["readResource"]>[0]): Promise<OrvletMcpAppReadResourceResult> {
    const app = this.requireApp(id, serverName);
    if (!this.opened.has(id) && app.resourceUri !== uri) throw unavailable();
    const result = await this.during(this.forwarder.readResource({ toolCallId: id, serverName, uri }));
    this.requireApp(id, serverName);
    if (!result.ok) throw unavailable();
    this.opened.add(id);
    const { mimeType, html, uiMeta } = result.value;
    return {
      uri, mimeType, html, meta: {
        ...(uiMeta.declaredCsp ? { csp: Object.fromEntries(Object.entries(uiMeta.declaredCsp).map(([name, domains]) => [name, [...domains]])) } : {}),
        ...(uiMeta.declaredPermissions ? { permissions: Object.fromEntries(uiMeta.declaredPermissions.map((name) => [name, {}])) } : {}),
        ...(uiMeta.prefersBorder !== undefined ? { prefersBorder: uiMeta.prefersBorder } : {}),
      },
    };
  }

  async callTool(input: Parameters<Owner["callTool"]>[0], approve: (signal: AbortSignal) => Promise<boolean>): Promise<OrvletMcpAppCallToolResult> {
    const { externalAppId: id, serverName, toolName } = input;
    this.requireApp(id, serverName);
    if (!this.opened.has(id)) throw unavailable();
    const result = await this.during(this.forwarder.callTool({
      toolCallId: id, serverName, toolName, arguments: input.arguments,
      approveToolCall: async () => {
        this.requireApp(id, serverName);
        return await approve(this.lifetime.signal) ? "approved" : "denied";
      },
    }));
    this.requireApp(id, serverName);
    if (!result.ok) return { isError: true, content: [{ type: "text", text: result.message }] };
    if (Buffer.byteLength(JSON.stringify(result.value)) > MAX_RESULT_BYTES) throw unavailable();
    const parsed = reply.safeParse(result.value);
    if (!parsed.success) throw unavailable();
    return parsed.data;
  }

  dispose() {
    this.lifetime.abort();
    this.opened.clear();
    this.forwarder.dispose();
  }
}

/** The handler wrapper shares exactly one forwarder across turns on one `(connection, sessionId)`. */
export class AcpMcpAppSession {
  private active?: AcpMcpAppOwner;
  private activeBinding?: { connection: Connection; sessionId: string; workspaceKey: string; agentId: string };
  constructor(
    private readonly current: (connection: Connection, sessionId: string) => boolean,
    private readonly during: DuringActivity,
  ) {}

  get owner(): Owner | undefined { return this.active; }

  handlers(
    handlers: ExternalAgentTurnHandlers,
    connection: Connection,
    sessionId: string,
    workspacePath: string,
    agentId: string,
    workspaceIdentity?: string,
  ) {
    const workspaceKey = workspaceIdentity?.trim() || workspacePath;
    if (
      this.active &&
      (this.activeBinding?.connection !== connection ||
        this.activeBinding.sessionId !== sessionId ||
        this.activeBinding.workspaceKey !== workspaceKey ||
        this.activeBinding.agentId !== agentId)
    ) {
      this.reset();
    }
    let owner = this.active;
    if (!owner) {
      owner = new AcpMcpAppOwner(
        connection,
        sessionId,
        workspacePath,
        agentId,
        () => this.current(connection, sessionId) && this.active === owner,
        this.during,
        workspaceIdentity,
      );
      this.active = owner;
      this.activeBinding = { connection, sessionId, workspaceKey, agentId };
    }
    return { ...handlers, onUpdate: (update: ExternalAgentUpdate) => handlers.onUpdate(owner.bind(update)) };
  }

  reset() {
    this.active?.dispose();
    this.active = undefined;
    this.activeBinding = undefined;
  }
}
