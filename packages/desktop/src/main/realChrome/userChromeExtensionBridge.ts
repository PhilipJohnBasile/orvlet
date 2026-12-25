import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  WebSocket,
  WebSocketServer,
  type RawData,
} from "ws";
import type { CdpConnection, CdpEvent } from "./cdpConnection.js";
import {
  chromeExtensionIdFromManifestKey,
  decodeUserChromeExtensionPairingCode,
  encodeUserChromeExtensionPairingCode,
  userChromeExtensionInboundMessageSchema,
  userChromeExtensionOutboundMessageSchema,
  type UserChromeExtensionInboundMessage,
} from "./userChromeExtensionProtocol.js";
import { UserBrowserPageChannel, type PageShareEvent } from "./userChromePageShare.js";

const PAIRING_LIFETIME_MS = 120_000;
const HELLO_TIMEOUT_MS = 5_000;
const KEEPALIVE_INTERVAL_MS = 20_000;
const COMMAND_TIMEOUT_MS = 30_000;
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;
const WS_PATH = "/orvlet-browser-use";

export interface UserChromeExtensionPairing {
  extensionDirectory: string;
  pairingCode: string;
  expiresAt: number;
}

export interface UserChromeExtensionBridgeState {
  state: "disconnected" | "pairing" | "connected";
  extensionVersion?: string;
  error?: string;
}

/** Localhost-only authenticated transport from the packaged extension to Main. */
export class UserChromeExtensionBridge {
  private server: WebSocketServer | null = null;
  private pairing: { token: string; expiresAt: number; timer: NodeJS.Timeout } | null = null;
  private connection: UserChromeExtensionCdpConnection | null = null;
  private state: UserChromeExtensionBridgeState = { state: "disconnected" };
  private extensionId = "";
  private readonly listeners = new Set<(state: UserChromeExtensionBridgeState) => void>();
  private readonly shareListeners = new Set<(event: PageShareEvent) => void>();

  constructor(
    private readonly deps: {
      extensionDirectory: string;
      extensionId?: string;
      now?: () => number;
      onConnection?: (connection: CdpConnection, extensionVersion: string) => void;
      onDisconnect?: (reason?: string) => void;
    },
  ) {}

  getState(): UserChromeExtensionBridgeState {
    return { ...this.state };
  }

  onStateChange(listener: (state: UserChromeExtensionBridgeState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Page-share channel of the paired extension, or null when none is connected. */
  getPageChannel(): UserBrowserPageChannel | null {
    return this.connection && !this.connection.closed ? this.connection.pages : null;
  }

  onPageShare(listener: (event: PageShareEvent) => void): () => void {
    this.shareListeners.add(listener);
    return () => this.shareListeners.delete(listener);
  }

  private setState(state: UserChromeExtensionBridgeState): void {
    this.state = state;
    for (const listener of this.listeners) listener(this.getState());
  }

  async preparePairing(): Promise<UserChromeExtensionPairing> {
    if (this.connection && !this.connection.closed) {
      throw new Error("Disconnect the current Chrome extension before pairing again.");
    }
    await this.closePairingServer();
    this.extensionId ||= this.deps.extensionId ?? (await userChromeExtensionId(this.deps.extensionDirectory));
    const token = randomBytes(32).toString("base64url");
    const expiresAt = (this.deps.now ?? Date.now)() + PAIRING_LIFETIME_MS;
    const server = new WebSocketServer({
      host: "127.0.0.1",
      port: 0,
      path: WS_PATH,
      maxPayload: MAX_PAYLOAD_BYTES,
      verifyClient: (info, done) => {
        const origin = info.origin;
        const remote = info.req.socket.remoteAddress;
        const loopback = remote === "127.0.0.1" || remote === "::ffff:127.0.0.1";
        done(loopback && origin === `chrome-extension://${this.extensionId}`, 403);
      },
    });
    this.server = server;
    server.on("connection", (socket) => this.acceptSocket(socket, token, expiresAt));
    server.on("error", (error) => {
      this.setState({ state: "disconnected", error: error.message });
      this.closePairingServer().catch(() => undefined);
    });
    await new Promise<void>((resolve, reject) => {
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      server.once("listening", onListening);
      server.once("error", onError);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      await this.closePairingServer();
      throw new Error("Orvlet could not open its local Chrome extension pairing socket.");
    }
    const timer = setTimeout(() => {
      if (this.pairing?.token !== token) return;
      this.pairing = null;
      this.setState({ state: "disconnected", error: "Chrome extension pairing expired." });
      if (!this.connection) void this.closePairingServer();
    }, PAIRING_LIFETIME_MS);
    timer.unref?.();
    this.pairing = { token, expiresAt, timer };
    this.setState({ state: "pairing" });
    return {
      extensionDirectory: this.deps.extensionDirectory,
      pairingCode: encodeUserChromeExtensionPairingCode({
        version: 1,
        endpoint: `ws://127.0.0.1:${address.port}${WS_PATH}`,
        token,
      }),
      expiresAt,
    };
  }

  disconnect(reason?: string): void {
    this.clearPairing();
    const connection = this.connection;
    this.connection = null;
    connection?.close();
    void this.closePairingServer();
    this.setState({ state: "disconnected", ...(reason ? { error: reason } : {}) });
  }

  dispose(): void {
    this.disconnect();
    this.listeners.clear();
    this.shareListeners.clear();
  }

  private acceptSocket(socket: WebSocket, expectedToken: string, expiresAt: number): void {
    if (this.connection && !this.connection.closed) {
      socket.close(4001, "Orvlet already has a connected extension.");
      return;
    }
    let authenticated = false;
    const timer = setTimeout(() => socket.close(4002, "Pairing timed out."), HELLO_TIMEOUT_MS);
    timer.unref?.();
    const onMessage = (raw: RawData) => {
      const message = parseInbound(raw);
      if (!message) {
        socket.close(1008, "Invalid Orvlet extension message.");
        return;
      }
      if (!authenticated) {
        if (
          message.type !== "hello" ||
          (this.deps.now ?? Date.now)() >= expiresAt ||
          !safeEqual(message.token, expectedToken) ||
          this.pairing?.token !== expectedToken
        ) {
          socket.close(4003, "Pairing code is invalid or expired.");
          return;
        }
        authenticated = true;
        clearTimeout(timer);
        socket.removeListener("message", onMessage);
        this.clearPairing();
        socket.send(JSON.stringify({ type: "helloAck", version: 1 }));
        const connection = new UserChromeExtensionCdpConnection(socket, (reason) => {
          if (this.connection !== connection) return;
          this.connection = null;
          this.setState({ state: "disconnected", ...(reason ? { error: reason } : {}) });
          this.deps.onDisconnect?.(reason);
          void this.closePairingServer();
        });
        this.connection = connection;
        connection.pages.onShare((event) => {
          for (const listener of this.shareListeners) listener(event);
        });
        this.setState({ state: "connected", extensionVersion: message.extensionVersion });
        this.deps.onConnection?.(connection, message.extensionVersion);
        return;
      }
      this.connection?.receive(message);
    };
    socket.on("message", onMessage);
    socket.on("close", () => clearTimeout(timer));
    socket.on("error", () => clearTimeout(timer));
  }

  private clearPairing(): void {
    if (!this.pairing) return;
    clearTimeout(this.pairing.timer);
    this.pairing = null;
  }

  private async closePairingServer(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    for (const client of server.clients) client.close(1001, "Orvlet disconnected.");
    await new Promise<void>((resolve) => {
      if (!server.address()) {
        resolve();
        return;
      }
      server.close(() => resolve());
    });
  }
}

class UserChromeExtensionCdpConnection implements CdpConnection {
  private nextId = 1;
  private closedValue = false;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  private readonly eventListeners = new Set<(event: CdpEvent) => void>();
  private readonly closeListeners = new Set<() => void>();
  private readonly keepalive: NodeJS.Timeout;
  readonly pages = new UserBrowserPageChannel({ post: (value) => this.post(value) });

  constructor(
    private readonly socket: WebSocket,
    private readonly onClosed: (reason?: string) => void,
  ) {
    this.keepalive = setInterval(() => {
      this.post({ type: "ping" });
    }, KEEPALIVE_INTERVAL_MS);
    this.keepalive.unref?.();
    socket.on("message", (raw: RawData) => {
      const message = parseInbound(raw);
      if (!message || message.type === "hello") {
        socket.close(1008, "Invalid Orvlet extension response.");
        return;
      }
      this.receive(message);
    });
    socket.on("close", (_code, reason) => this.finish(reason.toString() || undefined));
    socket.on("error", (error) => this.finish(error.message));
  }

  get closed(): boolean {
    return this.closedValue;
  }

  send(method: string, params?: unknown, sessionId?: string): Promise<unknown> {
    if (this.closedValue) return Promise.reject(new Error("The Chrome extension is disconnected."));
    const id = this.nextId++;
    const parsed = userChromeExtensionOutboundMessageSchema.safeParse({
      type: "command",
      id,
      method,
      params: params ?? {},
      ...(sessionId ? { sessionId } : {}),
    });
    if (!parsed.success) {
      return Promise.reject(new Error(`Chrome extension command '${method}' is not supported.`));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The Chrome extension did not answer ${method} in time.`));
      }, COMMAND_TIMEOUT_MS);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      if (!this.post(parsed.data)) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error("The Chrome extension connection is not writable."));
      }
    });
  }

  onEvent(listener: (event: CdpEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  close(): void {
    if (!this.closedValue) this.socket.close(1000, "Disconnected by Orvlet.");
  }

  receive(message: UserChromeExtensionInboundMessage): void {
    if (message.type === "pong") return;
    if (message.type === "pageResponse" || message.type === "pageShare") {
      this.pages.handle(message);
      return;
    }
    if (message.type === "event") {
      for (const listener of this.eventListeners) {
        listener({ method: message.method, params: message.params, ...(message.sessionId ? { sessionId: message.sessionId } : {}) });
      }
      return;
    }
    if (message.type !== "response") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error !== undefined) pending.reject(new Error(message.error));
    else pending.resolve(message.result);
  }

  private post(value: unknown): boolean {
    if (this.closedValue || this.socket.readyState !== WebSocket.OPEN) return false;
    try {
      const raw = JSON.stringify(value);
      if (Buffer.byteLength(raw) > MAX_PAYLOAD_BYTES) return false;
      this.socket.send(raw);
      return true;
    } catch {
      return false;
    }
  }

  private finish(reason?: string): void {
    if (this.closedValue) return;
    this.closedValue = true;
    clearInterval(this.keepalive);
    this.pages.closeAll(reason);
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason || "The Chrome extension connection closed."));
    }
    this.pending.clear();
    for (const listener of this.closeListeners) listener();
    this.onClosed(reason);
  }
}

function parseInbound(raw: RawData): UserChromeExtensionInboundMessage | null {
  try {
    const text = Buffer.isBuffer(raw)
      ? raw.toString("utf8")
      : Array.isArray(raw)
        ? Buffer.concat(raw).toString("utf8")
        : Buffer.from(raw as ArrayBuffer).toString("utf8");
    const value = JSON.parse(text) as unknown;
    const parsed = userChromeExtensionInboundMessageSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function safeEqual(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

export function userChromeExtensionDirectory(input: {
  resourcesPath: string;
  appPath: string;
  isPackaged: boolean;
}): string {
  return input.isPackaged
    ? join(input.resourcesPath, "orvlet-chrome-extension")
    : join(input.appPath, "resources", "orvlet-chrome-extension");
}

export async function userChromeExtensionId(extensionDirectory: string): Promise<string> {
  const manifestText = await readFile(join(extensionDirectory, "manifest.json"), "utf8");
  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestText) as unknown;
  } catch {
    throw new Error("The Orvlet Chrome extension manifest is invalid.");
  }
  if (!manifest || typeof manifest !== "object") {
    throw new Error("The Orvlet Chrome extension manifest is invalid.");
  }
  return chromeExtensionIdFromManifestKey((manifest as { key?: unknown }).key);
}

export function decodeExtensionPairingCode(code: string): ReturnType<typeof decodeUserChromeExtensionPairingCode> {
  return decodeUserChromeExtensionPairingCode(code);
}
