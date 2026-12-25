// MCP channels (specs/mcp-channels.md): events an MCP server pushes into a running task, and the
// relay of approval prompts to the server. The hub holds no connection; the adapter feeds it.
import { z } from "zod";
import type {
  Logger,
  McpChannelApprovalReply,
  McpChannelApprovalRequest,
  McpChannelEvent,
  McpServerConfig,
} from "@orvlet/contracts";
import type { McpClient } from "./adapter-types.js";

export const CHANNEL_CAPABILITY = "claude/channel";
export const CHANNEL_PERMISSION_CAPABILITY = "claude/channel/permission";
export const CHANNEL_NOTIFICATION = "notifications/claude/channel";
export const CHANNEL_PERMISSION_REQUEST_NOTIFICATION = "notifications/claude/channel/permission_request";
export const CHANNEL_PERMISSION_NOTIFICATION = "notifications/claude/channel/permission";
export const CHANNEL_MAX_CONTENT_CHARS = 20_000;
export const CHANNEL_MAX_EVENTS_PER_MINUTE = 20;
const MAX_META_ENTRIES = 20;
const MAX_META_CHARS = 200;
const MAX_PREVIEW_CHARS = 2_000;

export const channelEventParamsSchema = z.looseObject({
  content: z.unknown(),
  meta: z.unknown().optional(),
});
export const channelPermissionReplyParamsSchema = z.looseObject({
  request_id: z.string().min(1).max(200),
  behavior: z.enum(["allow", "deny"]),
});

type Experimental = Record<string, unknown> | undefined;

/** True when the connected server declared the capability under `experimental`. */
export function serverDeclaresChannelCapability(client: Pick<McpClient, "getServerCapabilities">, name: string): boolean {
  const experimental = (client.getServerCapabilities() as { experimental?: Experimental } | undefined)?.experimental;
  return Boolean(experimental && Object.prototype.hasOwnProperty.call(experimental, name));
}

function sanitizeMeta(raw: unknown): Record<string, string> {
  const meta: Record<string, string> = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return meta;
  for (const [key, value] of Object.entries(raw).slice(0, MAX_META_ENTRIES)) {
    if (typeof value === "string" && /^[A-Za-z0-9_]{1,64}$/u.test(key)) meta[key] = value.slice(0, MAX_META_CHARS);
  }
  return meta;
}

/** The sender named by the event's meta, when any. */
export function channelSender(meta: Record<string, string>): string | undefined {
  return meta.sender ?? meta.user ?? meta.sender_id;
}

/** Whether the allowlist admits this sender. An empty list admits nobody; `*` admits everybody. */
export function senderAllowed(allowed: readonly string[] | undefined, sender: string | undefined): boolean {
  if (!allowed || allowed.length === 0) return false;
  if (allowed.includes("*")) return true;
  return sender !== undefined && allowed.includes(sender);
}

interface Listener {
  listener: (event: McpChannelEvent) => void;
  serverNames: ReadonlySet<string>;
}

interface PendingRelay {
  servers: Set<string>;
  resolve: (reply: McpChannelApprovalReply | undefined) => void;
}

export class McpChannelHub {
  private readonly listeners = new Set<Listener>();
  private readonly pending = new Map<string, PendingRelay>();
  private readonly windows = new Map<string, number[]>();

  constructor(private readonly logger?: Logger) {}

  subscribe(listener: (event: McpChannelEvent) => void, serverNames: readonly string[]): () => void {
    const entry: Listener = { listener, serverNames: new Set(serverNames) };
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  /** Applies the settings and delivers an admitted event; returns whether it was delivered. */
  handleEvent(serverName: string, config: McpServerConfig, params: unknown, now = Date.now()): boolean {
    if (config.channelEnabled !== true) return false;
    const parsed = channelEventParamsSchema.safeParse(params);
    const content = parsed.success ? parsed.data.content : undefined;
    if (typeof content !== "string" || content.trim().length === 0 || content.length > CHANNEL_MAX_CONTENT_CHARS) {
      this.logger?.warn("MCP channel event dropped: unusable content", {
        event: "mcp.channel.dropped", mcpServerName: serverName, reason: "content", status: "cancelled",
      });
      return false;
    }
    const meta = sanitizeMeta(parsed.data?.meta);
    const sender = channelSender(meta);
    if (!senderAllowed(config.channelAllowedSenders, sender)) {
      this.logger?.warn("MCP channel event dropped: sender is not allowlisted", {
        event: "mcp.channel.dropped", mcpServerName: serverName, reason: "sender", status: "cancelled",
      });
      return false;
    }
    const recent = (this.windows.get(serverName) ?? []).filter((at) => now - at < 60_000);
    if (recent.length >= CHANNEL_MAX_EVENTS_PER_MINUTE) {
      this.windows.set(serverName, recent);
      this.logger?.warn("MCP channel event dropped: rate limit", {
        event: "mcp.channel.dropped", mcpServerName: serverName, reason: "rate", status: "cancelled",
      });
      return false;
    }
    recent.push(now);
    this.windows.set(serverName, recent);
    const event: McpChannelEvent = { serverName, content, meta, ...(sender ? { sender } : {}) };
    let delivered = false;
    for (const entry of this.listeners) {
      if (!entry.serverNames.has(serverName)) continue;
      try {
        entry.listener(event);
        delivered = true;
      } catch (error) {
        this.logger?.warn("MCP channel listener failed", {
          event: "mcp.channel.listener_failed", mcpServerName: serverName, status: "failed",
          errorMessage: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return delivered;
  }

  /** A permission reply from `serverName`; honored once, for a request that was sent to that server. */
  handlePermissionReply(serverName: string, params: unknown): boolean {
    const parsed = channelPermissionReplyParamsSchema.safeParse(params);
    if (!parsed.success) return false;
    const relay = this.pending.get(parsed.data.request_id);
    if (!relay || !relay.servers.has(serverName)) return false;
    this.pending.delete(parsed.data.request_id);
    relay.resolve({ serverName, behavior: parsed.data.behavior });
    return true;
  }

  /**
   * Sends the prompt to the given targets and resolves with the first valid reply, or undefined when
   * there is no target, the signal aborts or the hub is asked to cancel.
   */
  async relayApproval(
    request: McpChannelApprovalRequest,
    targets: ReadonlyArray<{ name: string; client: Pick<McpClient, "notification"> }>,
    signal?: AbortSignal,
  ): Promise<McpChannelApprovalReply | undefined> {
    if (targets.length === 0 || signal?.aborted) return undefined;
    if (this.pending.has(request.requestId)) return undefined;
    return await new Promise<McpChannelApprovalReply | undefined>((resolve) => {
      const done = (reply: McpChannelApprovalReply | undefined) => {
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(request.requestId);
        resolve(reply);
      };
      const onAbort = () => done(undefined);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(request.requestId, { servers: new Set(targets.map((target) => target.name)), resolve: done });
      let failed = 0;
      for (const target of targets) {
        void target.client
          .notification({
            method: CHANNEL_PERMISSION_REQUEST_NOTIFICATION,
            params: {
              request_id: request.requestId,
              tool_name: request.toolName,
              description: request.description.slice(0, MAX_PREVIEW_CHARS),
              input_preview: request.inputPreview.slice(0, MAX_PREVIEW_CHARS),
            },
          } as never)
          .catch(() => {
            failed += 1;
            if (failed === targets.length) done(undefined);
          });
      }
    });
  }
}
