// HTTP routes of plugin extensions (specs/plugin-surfaces.md, "HTTP routes"): one listener per plugin
// and task on 127.0.0.1, token-authenticated, refusing browsers (Origin) and foreign Host headers,
// with body, response, time and concurrency limits. A handler gets the request and nothing else.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, open, rename, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { ensurePrivateFolder } from "@orvlet/shared/provider-host-record";
import { recordExtensionError } from "./error-log.js";
import type { LoadedExtension } from "./loader.js";
import { PLUGIN_ROUTE_MAX_PER_PLUGIN, type ExtensionRouteRegistration } from "./registrations.js";

export const PLUGIN_ROUTE_TIMEOUT_MS = 10_000;
export const PLUGIN_ROUTE_MAX_RESPONSE_BYTES = 1024 * 1024;
export const PLUGIN_ROUTE_MAX_CONCURRENT = 4;
/** The whole request body must arrive within this time. */
export const PLUGIN_ROUTE_BODY_TIMEOUT_MS = 10_000;

export interface PluginRouteListener {
  pluginId: string;
  url: string;
  token: string;
  discoveryFile: string;
}

export interface PluginRoutes {
  listeners: readonly PluginRouteListener[];
  dispose(): Promise<void>;
}

function hashKey(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

function sameToken(left: string, right: string): boolean {
  return timingSafeEqual(createHash("sha256").update(left).digest(), createHash("sha256").update(right).digest());
}

/** `{home}/.orvlet/v2/run/plugin-routes`: `$ORVLET_DESKTOP_HOME_DIR`, else `$HOME`, else the account's home. */
export function pluginRoutesRoot(env: NodeJS.ProcessEnv): string {
  const home = env.ORVLET_DESKTOP_HOME_DIR?.trim() || env.HOME?.trim() || homedir();
  return join(home, ".orvlet", "v2", "run", "plugin-routes");
}

function send(response: ServerResponse, status: number, body: string, contentType = "text/plain; charset=utf-8"): void {
  const bytes = Buffer.from(body, "utf8");
  response.writeHead(status, { "Content-Type": contentType, "Content-Length": String(bytes.length) });
  response.end(bytes);
}

function readBody(request: IncomingMessage, limit: number): Promise<string | "too-large" | "timeout"> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    const timer = setTimeout(() => resolve("timeout"), PLUGIN_ROUTE_BODY_TIMEOUT_MS);
    request.on("close", () => clearTimeout(timer));
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    request.on("end", () => {
      clearTimeout(timer);
      resolve(tooLarge ? "too-large" : Buffer.concat(chunks).toString("utf8"));
    });
    request.on("error", reject);
  });
}

interface BoundRoute {
  route: ExtensionRouteRegistration;
  extension: LoadedExtension;
}

async function writeDiscovery(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${process.pid}.tmp`;
  const handle = await open(temporary, "w", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value)}\n`, "utf8");
  } finally {
    await handle.close();
  }
  await chmod(temporary, 0o600);
  await rename(temporary, file);
}

async function listen(pluginId: string, routes: BoundRoute[], root: string, sessionId: string): Promise<{ listener: PluginRouteListener; server: Server }> {
  const token = randomBytes(32).toString("hex");
  let port = 0;
  let active = 0;
  const server = createServer((request, response) => {
    void (async () => {
      if (request.headers.host !== `127.0.0.1:${port}` || request.headers.origin !== undefined) {
        send(response, 403, "Forbidden");
        return;
      }
      const auth = request.headers.authorization ?? "";
      const presented = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length).trim() : "";
      if (!presented || !sameToken(presented, token)) {
        send(response, 401, "Unauthorized");
        return;
      }
      const url = new URL(request.url ?? "/", `http://127.0.0.1:${port}`);
      const forPath = routes.filter((bound) => bound.route.path === url.pathname);
      if (forPath.length === 0) {
        send(response, 404, "Not found");
        return;
      }
      const bound = forPath.find((candidate) => candidate.route.method === request.method);
      if (!bound) {
        send(response, 405, "Method not allowed");
        return;
      }
      if (active >= PLUGIN_ROUTE_MAX_CONCURRENT) {
        send(response, 429, "Too many requests");
        return;
      }
      active += 1;
      // The slot is freed when the handler really finishes: an extension function cannot be killed,
      // so a handler that timed out keeps its slot until it settles.
      let handlerRunning: Promise<void> | undefined;
      // Set only once the handler really started: a call that returns before it (the extension was
      // disposed, the call was cancelled) frees the slot at once.
      let handlerStarted = false;
      try {
        const body = await readBody(request, bound.route.maxBodyBytes);
        if (body === "too-large") {
          send(response, 413, "Request body too large");
          return;
        }
        if (body === "timeout") {
          response.on("finish", () => request.destroy());
          send(response, 408, "The request body did not arrive in time");
          return;
        }
        let finished!: () => void;
        handlerRunning = new Promise<void>((resolve) => {
          finished = resolve;
        });
        const tracked = (...args: unknown[]) => {
          handlerStarted = true;
          try {
            const value = bound.route.handler(...args);
            Promise.resolve(value).then(finished, finished);
            return value;
          } catch (error) {
            finished();
            throw error;
          }
        };
        const contentType = request.headers["content-type"];
        const result = await bound.extension.invoke<unknown>(
          "route",
          tracked,
          [
            {
              method: bound.route.method,
              path: url.pathname,
              query: Object.fromEntries(url.searchParams.entries()),
              ...(typeof contentType === "string" ? { contentType } : {}),
              body,
            },
          ],
          PLUGIN_ROUTE_TIMEOUT_MS,
        );
        if (!result.ok) {
          send(response, /timed out|timeout/iu.test(result.message) ? 504 : 500, "The plugin route failed.");
          return;
        }
        const value = (typeof result.value === "object" && result.value !== null ? result.value : {}) as {
          status?: unknown;
          contentType?: unknown;
          body?: unknown;
        };
        const status = typeof value.status === "number" && value.status >= 200 && value.status <= 599 ? Math.trunc(value.status) : 200;
        const text = value.body === undefined ? "" : typeof value.body === "string" ? value.body : JSON.stringify(value.body);
        if (Buffer.byteLength(text, "utf8") > PLUGIN_ROUTE_MAX_RESPONSE_BYTES) {
          send(response, 500, "The plugin's response is too large.");
          return;
        }
        const type =
          typeof value.contentType === "string" && /^[\w.+-]+\/[\w.+-]+(;\s*charset=[\w-]+)?$/u.test(value.contentType)
            ? value.contentType
            : typeof value.body === "string" || value.body === undefined
              ? "text/plain; charset=utf-8"
              : "application/json";
        send(response, status, text, type);
      } catch {
        if (!response.headersSent) send(response, 500, "The plugin route failed.");
      } finally {
        if (handlerRunning && handlerStarted) void handlerRunning.then(() => (active -= 1));
        else active -= 1;
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  port = typeof address === "object" && address ? address.port : 0;
  const folder = join(root, hashKey(pluginId));
  await ensurePrivateFolder(folder);
  const discoveryFile = join(folder, `${hashKey(sessionId)}.json`);
  const listener: PluginRouteListener = { pluginId, url: `http://127.0.0.1:${port}`, token, discoveryFile };
  await writeDiscovery(discoveryFile, {
    version: 1,
    pluginId,
    url: listener.url,
    token,
    routes: routes.map((bound) => ({ method: bound.route.method, path: bound.route.path })),
  });
  return { listener, server };
}

/** Starts the listeners for the loaded plugin extensions that registered routes. */
export async function startPluginRoutes(input: {
  loaded: readonly LoadedExtension[];
  env: NodeJS.ProcessEnv;
  sessionId: string;
}): Promise<PluginRoutes> {
  const byPlugin = new Map<string, BoundRoute[]>();
  for (const extension of input.loaded) {
    const pluginId = extension.candidate.pluginId;
    if (extension.candidate.source !== "plugin" || !pluginId) continue;
    const bound = byPlugin.get(pluginId) ?? [];
    for (const route of extension.registrations.routes) {
      if (bound.length >= PLUGIN_ROUTE_MAX_PER_PLUGIN) {
        recordExtensionError(extension.candidate.id, "load", `A plugin may serve at most ${PLUGIN_ROUTE_MAX_PER_PLUGIN} routes; ${route.method} ${route.path} is not served.`);
        continue;
      }
      if (bound.some((other) => other.route.method === route.method && other.route.path === route.path)) {
        recordExtensionError(extension.candidate.id, "load", `Route ${route.method} ${route.path} is already registered by this plugin.`);
        continue;
      }
      bound.push({ route, extension });
    }
    if (bound.length > 0) byPlugin.set(pluginId, bound);
  }
  const root = pluginRoutesRoot(input.env);
  const started: Array<{ listener: PluginRouteListener; server: Server }> = [];
  for (const [pluginId, routes] of byPlugin) {
    try {
      started.push(await listen(pluginId, routes, root, input.sessionId));
    } catch (error) {
      for (const bound of routes) {
        recordExtensionError(bound.extension.candidate.id, "load", `Routes could not start: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return {
    listeners: started.map((entry) => entry.listener),
    async dispose() {
      await Promise.all(
        started.map(async ({ listener, server }) => {
          server.closeAllConnections?.();
          await new Promise<void>((resolve) => server.close(() => resolve()));
          await rm(listener.discoveryFile, { force: true });
        }),
      );
    },
  };
}
