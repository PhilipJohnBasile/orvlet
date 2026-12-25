/**
 * VNC framebuffer sessions (specs/vnc-framebuffer-preview.md). Main owns every connection; each
 * session belongs to the web contents (owner id) that connected it. No Electron import: the IPC
 * layer (framebufferIpc.ts) supplies the owner ids and the event sink.
 */
import { randomUUID } from "node:crypto";
import { connect as netConnect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import {
  FRAMEBUFFER_MAX_SESSIONS,
  validateFramebufferConnectRequest,
  type FramebufferConnectResult,
  type FramebufferEvent,
  type FramebufferKeyInput,
  type FramebufferPointerInput,
} from "@orvlet/shared/framebuffer";
import { extractRegion, RfbError, startRfbSession, type RfbRegion, type RfbSession } from "./rfbClient.js";

const CONNECT_TIMEOUT_MS = 10_000;

export interface FramebufferSessionsOptions {
  /** Delivers an event to the owner of a session. */
  send(ownerId: number, event: FramebufferEvent): void;
  logger?: { info(message: string): void };
  /** Opens the TCP connection (tests may substitute). */
  openSocket?: (host: string, port: number) => Duplex;
  connectTimeoutMs?: number;
}

interface FrameFlow {
  /** Bounding box of everything changed since the last frame sent. */
  dirty: RfbRegion | null;
  inFlight: boolean;
  /** Sequence number of the last frame sent; only its ack releases the next frame. */
  seq: number;
  flushTimer?: ReturnType<typeof setTimeout>;
}

interface Entry {
  ownerId: number;
  session: RfbSession;
  label: string;
  flow: FrameFlow;
}

function union(a: RfbRegion | null, b: RfbRegion): RfbRegion {
  if (!a) return { ...b };
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y };
}

export interface FramebufferSessions {
  connect(ownerId: number, request: unknown): Promise<FramebufferConnectResult>;
  pointer(ownerId: number, input: FramebufferPointerInput): void;
  key(ownerId: number, input: FramebufferKeyInput): void;
  /** Sends the whole current framebuffer to the owner (a re-attached viewer). */
  refresh(ownerId: number, sessionId: string): void;
  /** The viewer handled frame `seq`: when it is the latest frame sent, the next pending one may go. */
  ack(ownerId: number, sessionId: string, seq: number): void;
  disconnect(ownerId: number, sessionId: string): void;
  /** Ends every session of an owner (its web contents went away). */
  disconnectOwner(ownerId: number): void;
  count(): number;
  dispose(): void;
}

function defaultOpenSocket(host: string, port: number): Socket {
  return netConnect({ host, port });
}

export function createFramebufferSessions(options: FramebufferSessionsOptions): FramebufferSessions {
  const sessions = new Map<string, Entry>();
  let pending = 0;
  const openSocket = options.openSocket ?? defaultOpenSocket;
  const timeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;
  // One frame in flight and one pending bounding box per session (specs/vnc-framebuffer-preview.md).
  // No timeout: while the viewer does not answer (unresponsive or hidden), nothing more is sent.
  const flush = (sessionId: string, ownerId: number, session: RfbSession, flow: FrameFlow) => {
    flow.flushTimer = undefined;
    if (flow.inFlight || !flow.dirty) return;
    const width = session.width();
    const height = session.height();
    const region = flow.dirty;
    flow.dirty = null;
    const x = Math.max(0, Math.min(region.x, width));
    const y = Math.max(0, Math.min(region.y, height));
    const clipped = { x, y, width: Math.max(0, Math.min(region.x + region.width, width) - x), height: Math.max(0, Math.min(region.y + region.height, height) - y) };
    if (clipped.width === 0 || clipped.height === 0) return;
    flow.inFlight = true;
    flow.seq += 1;
    options.send(ownerId, { sessionId, kind: "rects", seq: flow.seq, rects: [{ ...clipped, data: extractRegion(session.framebuffer(), width, clipped) }] });
  };
  const release = (sessionId: string, ownerId: number, session: RfbSession, flow: FrameFlow) => {
    flow.inFlight = false;
    if (flow.dirty && !flow.flushTimer) flow.flushTimer = setTimeout(() => flush(sessionId, ownerId, session, flow), 0);
  };
  const markDirty = (sessionId: string, ownerId: number, session: RfbSession, flow: FrameFlow, region: RfbRegion) => {
    flow.dirty = union(flow.dirty, region);
    if (!flow.inFlight && !flow.flushTimer) flow.flushTimer = setTimeout(() => flush(sessionId, ownerId, session, flow), 0);
  };
  const stopFlow = (flow: FrameFlow) => {
    clearTimeout(flow.flushTimer);
    flow.dirty = null;
  };

  const owned = (ownerId: number, sessionId: string) => {
    const entry = sessions.get(sessionId);
    return entry && entry.ownerId === ownerId ? entry : undefined;
  };

  async function connect(ownerId: number, request: unknown): Promise<FramebufferConnectResult> {
    const validated = validateFramebufferConnectRequest(request);
    if (!validated.ok) return { ok: false, code: "invalid_request", message: validated.message };
    if (sessions.size + pending >= FRAMEBUFFER_MAX_SESSIONS) {
      return { ok: false, code: "too_many_sessions", message: `At most ${FRAMEBUFFER_MAX_SESSIONS} VNC connections can be open.` };
    }
    const { host, port, password } = validated.request;
    const label = `${host.includes(":") ? `[${host}]` : host}:${port}`;
    const sessionId = randomUUID();
    pending += 1;
    const socket = openSocket(host, port);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flow: FrameFlow = { dirty: null, inFlight: false, seq: 0 };
    let started: RfbSession | null = null;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new RfbError("timeout", `No answer from ${label} within ${Math.round(timeoutMs / 1000)} s.`)), timeoutMs);
      });
      const session = await Promise.race([
        startRfbSession({
          socket,
          ...(password ? { password } : {}),
          onUpdate: (regions) => {
            const entry = sessions.get(sessionId);
            const session = entry?.session ?? started;
            if (!session) {
              // Not registered yet: collect into the bounding box; it is sent once the session is.
              for (const region of regions) flow.dirty = union(flow.dirty, region);
              return;
            }
            for (const region of regions) markDirty(sessionId, ownerId, session, flow, region);
          },
          onResize: (width, height) => {
            options.send(ownerId, { sessionId, kind: "resize", width, height });
            flow.dirty = { x: 0, y: 0, width, height };
          },
          onClose: (reason) => {
            stopFlow(flow);
            if (!sessions.delete(sessionId)) return;
            options.logger?.info(`[framebuffer] ${label} closed`);
            options.send(ownerId, { sessionId, kind: "closed", reason });
          },
        }),
        timeout,
      ]);
      started = session;
      sessions.set(sessionId, { ownerId, session, label, flow });
      // Updates decoded before the session was registered were collected in `flow.dirty`; send them now.
      if (flow.dirty) markDirty(sessionId, ownerId, session, flow, flow.dirty);
      options.logger?.info(`[framebuffer] connected to ${label}`);
      return { ok: true, sessionId, width: session.width(), height: session.height(), name: session.name };
    } catch (error) {
      socket.destroy();
      const code = error instanceof RfbError ? error.code : "connect_failed";
      const message = error instanceof Error ? error.message : String(error);
      options.logger?.info(`[framebuffer] ${label} failed: ${code}`);
      return { ok: false, code, message };
    } finally {
      pending -= 1;
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  return {
    connect,
    pointer(ownerId, input) {
      owned(ownerId, input.sessionId)?.session.sendPointer(input.x, input.y, input.buttons);
    },
    key(ownerId, input) {
      owned(ownerId, input.sessionId)?.session.sendKey(input.keysym, input.down);
    },
    refresh(ownerId, sessionId) {
      const entry = owned(ownerId, sessionId);
      if (!entry) return;
      // A (re)attached viewer has drawn nothing yet: whatever was in flight is lost, so start over
      // with the whole framebuffer through the same one-frame-in-flight flow. The next frame gets a
      // new seq, so a late ack of the lost frame releases nothing.
      entry.flow.inFlight = false;
      markDirty(sessionId, ownerId, entry.session, entry.flow, { x: 0, y: 0, width: entry.session.width(), height: entry.session.height() });
    },
    ack(ownerId, sessionId, seq) {
      const entry = owned(ownerId, sessionId);
      // A late or repeated ack of an older frame never releases a second frame.
      if (entry && entry.flow.inFlight && seq === entry.flow.seq) release(sessionId, ownerId, entry.session, entry.flow);
    },
    disconnect(ownerId, sessionId) {
      owned(ownerId, sessionId)?.session.close();
    },
    disconnectOwner(ownerId) {
      for (const entry of sessions.values()) if (entry.ownerId === ownerId) entry.session.close();
    },
    count: () => sessions.size,
    dispose() {
      for (const entry of sessions.values()) entry.session.close();
    },
  };
}
