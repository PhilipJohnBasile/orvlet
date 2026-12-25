import { basename } from "node:path";
import { createHmac } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { limitApiBody } from "./apiBodyLimit.js";
import { resolveStaticFile, staticContentType } from "./httpStaticFiles.js";
import { hostname } from "node:os";
import { Hono, type Context } from "hono";
import { installOneTimeLogin, secretsEqual, tokenCookie } from "./serverLogin.js";
import { serve } from "@hono/node-server";
import { createNodeWebSocketUpgrade } from "./nodeWebSocketUpgrade.js";
import type { ServiceCollection } from "@orvlet/services";
import type { ServerRemoteInfo, ServerRemoteWorkspaceInfo } from "@orvlet/shared";
import {
  formatLogPrefix,
  SERVER_REMOTE_PROTOCOL_VERSION,
  ORVLET_RPC_HOST_CAPABILITY_HEADER,
  ORVLET_VERSION,
} from "@orvlet/shared/server-http-boot";
import type { RemoteConnection } from "./remote/index.js";
import { createHostCapabilityStore } from "./hostCapability.js";
import { formatExposedListenHostWarning, resolveServerListenHost } from "./listenHost.js";
import { isAllowedServerRequest } from "./requestOrigin.js";
import {
  attachChannelServer,
  loadServicesModule,
  type LazyServicesSource,
} from "./wsChannelBridge.js";

const log = (...args: unknown[]) =>
  console.log(formatLogPrefix("orvlet-server:http", process.pid), ...args);

/** stored web Remote connection under the model key for random ID */
const remoteConnections = new Map<string, RemoteConnection>();

function generateId(): string {
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

interface HttpServerOptions {
  serverId?: string;
  name?: string;
  host?: string;
  authRequired?: boolean;
  authToken?: string;
  /**
   * A one-time code for the page `orvlet --web` opens (specs/standalone-desktop.md): `/?login=<code>`
   * sets the token cookie once and redirects to `/`, so the browser command line never holds the token.
   */
  oneTimeLoginCode?: string;
  spaFallback?: boolean;
  staticRoot?: string;
  workspaces?: ServerRemoteWorkspaceInfo[];
}

function readTrimmedEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function resolveServerId(options: HttpServerOptions): string {
  return (
    options.serverId?.trim() || readTrimmedEnv("ORVLET_SERVER_ID") || hostname() || "orvlet-server"
  );
}

function resolveServerWorkspaces(options: HttpServerOptions): ServerRemoteWorkspaceInfo[] {
  if (options.workspaces) {
    return options.workspaces;
  }
  const workspacePath = readTrimmedEnv("ORVLET_SERVER_WORKSPACE") || process.cwd();
  return [
    {
      path: workspacePath,
      label: basename(workspacePath) || workspacePath,
    },
  ];
}

function createServerInfo(options: HttpServerOptions): ServerRemoteInfo {
  return {
    serverId: resolveServerId(options),
    ...(options.name?.trim() || readTrimmedEnv("ORVLET_SERVER_NAME")
      ? { name: options.name?.trim() || readTrimmedEnv("ORVLET_SERVER_NAME") }
      : {}),
    version: ORVLET_VERSION,
    protocolVersion: SERVER_REMOTE_PROTOCOL_VERSION,
    authRequired: options.authRequired ?? Boolean(readTrimmedEnv("ORVLET_SERVER_TOKEN")),
    workspaces: resolveServerWorkspaces(options),
    capabilities: {
      desktopContinuous: true,
      websocketRpc: true,
    },
  };
}

const orvletLiteTokenCookieName = "orvlet_lite_token";

function parseCookieHeader(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) {
    return cookies;
  }
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) {
      continue;
    }
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (name) {
      cookies.set(name, value);
    }
  }
  return cookies;
}

function hasValidLiteToken(c: Context, token: string, webToken: string): boolean {
  const url = new URL(c.req.url);
  if (secretsEqual(url.searchParams.get("token"), token)) {
    c.header("Set-Cookie", tokenCookie(orvletLiteTokenCookieName, webToken, c.req.url));
    return true;
  }
  const cookie = parseCookieHeader(c.req.header("cookie")).get(orvletLiteTokenCookieName);
  return secretsEqual(cookie, webToken) || secretsEqual(cookie, token);
}

function isTokenProtectedPath(pathname: string): boolean {
  return pathname === "/ws" || pathname.startsWith("/ws/") || pathname.startsWith("/api/");
}

export function createHttpServer(
  services: LazyServicesSource,
  port = 3030,
  options: HttpServerOptions = {},
) {
  const app = new Hono();
  const webSockets = createNodeWebSocketUpgrade(app, (error) => log("websocket error", error));
  const hostCapabilities = createHostCapabilityStore();

  // Without an explicit host the server stays on loopback; other interfaces are an opt-in.
  const listen = resolveServerListenHost({}, options.host);

  // Always on, with or without a token: a web page from another site must never reach these.
  app.use("*", async (c, next) => {
    const pathname = new URL(c.req.url).pathname;
    if (
      isTokenProtectedPath(pathname) &&
      !isAllowedServerRequest({
        origin: c.req.header("origin"),
        host: c.req.header("host"),
        loopbackOnly: !listen.exposed,
      })
    ) {
      return c.json({ error: "Forbidden" }, 403);
    }
    await next();
  });

  const authToken = options.authToken?.trim();
  const loginCode = options.oneTimeLoginCode?.trim();
  if (authToken) {
    const webToken = createHmac("sha256", authToken).update("orvlet:web-session:v1").digest("base64url");
    if (loginCode) installOneTimeLogin(app, webToken, loginCode, orvletLiteTokenCookieName);
    app.use("*", async (c, next) => {
      const pathname = new URL(c.req.url).pathname;
      const validToken = hasValidLiteToken(c, authToken, webToken);
      if (!isTokenProtectedPath(pathname) || validToken) {
        await next();
        return;
      }
      return c.json({ error: "Unauthorized" }, 401);
    });
  }

  app.use("/api/*", limitApiBody);
  app.get("/api/server-info", (c) => c.json(createServerInfo(options)));
  app.post("/api/rpc-host-capability", (c) => {
    if (c.req.header("origin") !== undefined || c.req.header("sec-fetch-site") !== undefined ||
        (authToken && !secretsEqual(c.req.query("token"), authToken))) {
      return c.json({ error: "A desktop Host credential is required." }, 403);
    }
    return c.json(hostCapabilities.issue());
  });

  // Normal `/ws` forever is terminal-client; browsers/Customer Customer Settings Old mode header
  // You can no longer raise yourself trusted host.
  app.get(
    "/ws",
    webSockets.webSocketRoute((ws) => {
      attachChannelServer(ws, services, "web-remote-replayable", log);
    }),
  );

  const upgradeTrustedHostWebSocket = webSockets.webSocketRoute((ws) => {
    attachChannelServer(ws, services, "desktop-continuous", log);
  });
  app.use("/ws/host", async (c, next) => {
    const capability = c.req.header(ORVLET_RPC_HOST_CAPABILITY_HEADER);
    if (!hostCapabilities.consume(capability)) {
      return c.json({ error: "Invalid or expired host capability" }, 401);
    }
    await next();
  });
  app.get("/ws/host", upgradeTrustedHostWebSocket);

  // Web Start a remote connection
  app.post("/api/connect-remote", async (c) => {
    const rawBody = await c.req.json();
    const [{ remoteTargetSchema, formatZodError }, { connectRemote, createRemoteBackend }] =
      await Promise.all([import("@orvlet/shared"), import("./remote/index.js")]);
    const parsedBody = remoteTargetSchema.safeParse(rawBody);
    if (!parsedBody.success) {
      return c.json({ error: `Invalid request body: ${formatZodError(parsedBody.error)}` }, 400);
    }
    const body = parsedBody.data;

    try {
      const backend = await createRemoteBackend(body);
      const connection = await connectRemote(backend);
      const id = generateId();
      remoteConnections.set(id, connection);

      return c.json({ id });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return c.json({ error: message }, 500);
    }
  });

  // Distance connection WebSocket The end point is far away services Bridge to the browser
  app.get(
    "/ws/remote/:id",
    webSockets.webSocketRoute((ws, c) => {
      const id = c.req.param("id");
      if (!id) {
        ws.close(4000, "Missing remote connection id");
        return;
      }
      const connection = remoteConnections.get(id);
      if (!connection) {
        ws.close(4004, "Remote connection not found");
        return;
      }
      // Connecting only to one WS The client uses, after removing from Map removed
      remoteConnections.delete(id);

      const remoteServicesPromise: Promise<ServiceCollection> = loadServicesModule().then((servicesMod) =>
        new servicesMod.ServiceCollection()
          .register(servicesMod.IFileService, connection.services.fileService)
          .register(servicesMod.IGitService, connection.services.gitService)
          .register(servicesMod.ISystemService, connection.services.systemService)
          .register(servicesMod.ITerminalService, connection.services.terminalService),
      );

      attachChannelServer(ws, remoteServicesPromise, "web-remote-replayable", log);
    }),
  );

  if (options.staticRoot?.trim()) {
    const staticRoot = options.staticRoot.trim();
    // MAC-25: Bounded loopback RAM cache + weak ETag/304 for fast WKWebView/browser reloads.
    const MAX_STATIC_CACHE_BYTES = 16 * 1024 * 1024;
    const MAX_STATIC_CACHE_ENTRY_BYTES = 2 * 1024 * 1024;
    type StaticCacheEntry = {
      body: Uint8Array;
      contentType: string;
      etag: string;
      mtimeMs: number;
      size: number;
      immutable: boolean;
    };
    const staticCache = new Map<string, StaticCacheEntry>();
    let staticCacheBytes = 0;

    const putStaticCache = (key: string, entry: StaticCacheEntry): void => {
      if (entry.body.byteLength > MAX_STATIC_CACHE_ENTRY_BYTES) return;
      const existing = staticCache.get(key);
      if (existing) {
        staticCacheBytes -= existing.body.byteLength;
        staticCache.delete(key);
      }
      while (staticCacheBytes + entry.body.byteLength > MAX_STATIC_CACHE_BYTES && staticCache.size > 0) {
        const oldestKey = staticCache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = staticCache.get(oldestKey);
        if (oldest) staticCacheBytes -= oldest.body.byteLength;
        staticCache.delete(oldestKey);
      }
      staticCache.set(key, entry);
      staticCacheBytes += entry.body.byteLength;
    };

    app.get("*", async (c) => {
      const pathname = new URL(c.req.url).pathname;
      const filePath = await resolveStaticFile(staticRoot, pathname, (options.spaFallback ?? true) && !isTokenProtectedPath(pathname));
      if (!filePath) {
        return c.notFound();
      }
      const isHtml = filePath.endsWith("index.html");
      const cacheControl = isHtml ? "no-cache" : "public, max-age=31536000, immutable";
      let entry = staticCache.get(filePath);
      if (entry) {
        if (!entry.immutable) {
          const info = await stat(filePath).catch(() => null);
          if (!info || info.mtimeMs !== entry.mtimeMs || info.size !== entry.size) {
            staticCacheBytes -= entry.body.byteLength;
            staticCache.delete(filePath);
            entry = undefined;
          }
        }
        if (entry) {
          // Refresh LRU recency.
          staticCache.delete(filePath);
          staticCache.set(filePath, entry);
        }
      }
      if (!entry) {
        const [info, body] = await Promise.all([stat(filePath), readFile(filePath)]);
        const etag = `W/"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`;
        const nextEntry: StaticCacheEntry = {
          body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
          contentType: staticContentType(filePath),
          etag,
          mtimeMs: info.mtimeMs,
          size: info.size,
          immutable: !isHtml,
        };
        putStaticCache(filePath, nextEntry);
        entry = nextEntry;
      }
      const ifNoneMatch = c.req.header("if-none-match");
      if (ifNoneMatch && ifNoneMatch === entry.etag) {
        return c.body(null, 304, {
          "Cache-Control": cacheControl,
          ETag: entry.etag,
        });
      }
      return c.body(entry.body as unknown as ArrayBuffer, 200, {
        "Cache-Control": cacheControl,
        "Content-Type": entry.contentType,
        ETag: entry.etag,
      });
    });
  }

  const server = serve({ fetch: app.fetch, hostname: listen.host, port }, () => {
    const address = server.address();
    const listenPort = typeof address === "object" && address ? address.port : port;
    log(`http://${listen.host.includes(":") ? `[${listen.host}]` : listen.host}:${listenPort}`);
    if (listen.exposed) {
      console.warn(formatExposedListenHostWarning(listen.host, Boolean(authToken)));
    }
  });

  webSockets.attach(server);

  return server;
}
