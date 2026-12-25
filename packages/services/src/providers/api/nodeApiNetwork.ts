import { readFile } from "node:fs/promises";
import { rootCertificates } from "node:tls";
import {
  createHostProxyRouter,
  describeExtraRoute,
  hasHostProxyExtras,
  type HostProxyExtras,
  type HostProxyRoutingDeps,
} from "./hostProxyRouting.js";
import { createSocks5Connector, type Socks5Endpoint } from "./socks5Connector.js";
import { Agent, ProxyAgent, fetch as undiciFetch, type Dispatcher } from "undici";

export { hostProxyExtrasFromSettings } from "./hostProxyRouting.js";

export interface HostApiNetworkOptions extends HostProxyExtras {
  httpProxy?: string;
  noProxy?: string;
  caCertPath?: string;
}

export interface HostApiNetworkTransport {
  fetch: typeof fetch;
  dispose(): void;
  disposeAndWait(): Promise<void>;
}

type HostProxyRoute =
  | { kind: "direct"; noProxyMatched?: boolean }
  | { kind: "proxy"; proxyUrl: string }
  | { kind: "socks"; endpoint: Socks5Endpoint }
  | { kind: "invalid"; reason: string };

function mergeHostApiCaCertificates(
  customCa: string,
  defaultCa: readonly string[] = rootCertificates,
): string[] {
  // Node of tls.ca It will be replaced instead of adding the default root certificate. only send the business agent CA Will not be allowed
  // The public network certificate re-signed by the intermediary loses the trust chain, so it must be retained simultaneously Node Confirmed root certificate.
  return [...defaultCa, customCa];
}

function normalizeProxyUrl(value: string): string | undefined {
  const candidate = /^\w[\w+.-]*:\/\//.test(value) ? value : `http://${value}`;
  try {
    const url = new URL(candidate);
    if (!url.hostname || !["http:", "https:"].includes(url.protocol)) {
      return undefined;
    }
    return url.href;
  } catch {
    return undefined;
  }
}

function matchesNoProxy(url: URL, value: string | undefined): boolean {
  const host = url.hostname.toLowerCase();
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return (value ?? "").split(/[\s,]+/).some((rawRule) => {
    const rule = rawRule.trim().toLowerCase();
    if (!rule) return false;
    if (rule === "*") return true;

    const ruleWithoutScheme = rule.replace(/^[a-z][a-z\d+.-]*:\/\//, "");
    const [ruleHost = "", rulePort] = ruleWithoutScheme.split(":");
    const normalizedHost = ruleHost.replace(/^\*\.?/, "").replace(/^\./, "");
    if (!normalizedHost) return false;
    const hostMatches = host === normalizedHost || host.endsWith(`.${normalizedHost}`);
    return hostMatches && (!rulePort || rulePort === port);
  });
}

export function resolveHostProxyForUrl(
  requestUrl: string | URL,
  options: HostApiNetworkOptions,
): HostProxyRoute {
  let url: URL;
  try {
    url = typeof requestUrl === "string" ? new URL(requestUrl) : requestUrl;
  } catch {
    return { kind: "direct" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { kind: "direct" };
  }
  if (matchesNoProxy(url, options.noProxy)) {
    return { kind: "direct", noProxyMatched: true };
  }
  const configuredProxy = options.httpProxy?.trim();
  if (!configuredProxy) {
    return { kind: "direct" };
  }
  const proxyUrl = normalizeProxyUrl(configuredProxy);
  return proxyUrl
    ? { kind: "proxy", proxyUrl }
    : { kind: "invalid", reason: "Configured Host proxy URL is invalid" };
}

interface HostApiNetworkTransportDependencies {
  routingDeps?: HostProxyRoutingDeps;
  createDispatcher?: typeof createDispatcher;
  fetchWithDispatcher?: (
    input: string,
    init: Omit<RequestInit, "dispatcher"> & { dispatcher: Dispatcher },
  ) => Promise<Response>;
}

export function createHostApiNetworkTransport(
  resolveOptions: () => Promise<HostApiNetworkOptions>,
  dependencies: HostApiNetworkTransportDependencies = {},
): HostApiNetworkTransport {
  // Host is independent Node The process, Electron Session.setProxy It does not affect it globalThis.fetch;
  // in NodeApiClient Export is injected on request dispatcher, Avoid taking telemetry Waiting for the other naked fetch The whole change.
  let optionsPromise: Promise<HostApiNetworkOptions> | undefined;
  let router: ReturnType<typeof createHostProxyRouter> | undefined;
  const dispatcherPromises = new Map<string, Promise<Dispatcher>>();
  let disposed = false;
  let generation = 0;
  let pendingDispatcherCreations = 0;
  let resolveDispatcherCreations: (() => void) | undefined;
  let dispatcherCreationsDone: Promise<void> | undefined;
  const lateDisposePromises: Promise<void>[] = [];
  let disposePromise: Promise<void> | undefined;
  let disposeMode: "close" | "destroy" | undefined;
  const dispatcherFactory = dependencies.createDispatcher ?? createDispatcher;
  const fetchWithDispatcher =
    dependencies.fetchWithDispatcher ??
    ((input, init) => undiciFetch(input, init as never) as unknown as Promise<Response>);

  const fetch: typeof globalThis.fetch = async (input, init) => {
    if (disposed) {
      throw new Error("Host API network transport has been disposed");
    }
    const requestGeneration = generation;
    if (!optionsPromise) {
      // The reading failure settings only affect the current request; Delete rejected promise, Avoid a moment IPC/Start the competition
      // the Host API Permanent lock dead while still keeping failed requests not back to the straight link.
      optionsPromise = resolveOptions().catch((error: unknown) => {
        optionsPromise = undefined;
        throw error;
      });
    }
    const options = await optionsPromise;
    if (disposed || generation !== requestGeneration) {
      throw new Error("Host API network transport has been disposed");
    }
    const requestUrl = input instanceof Request ? input.url : String(input);
    let route = resolveHostProxyForUrl(requestUrl, options);
    if (route.kind === "invalid") {
      throw new Error(route.reason);
    }
    let extraLabel: string | undefined;
    if (route.kind === "direct" && !route.noProxyMatched && hasHostProxyExtras(options)) {
      let target: URL | undefined;
      try {
        target = new URL(requestUrl);
      } catch {
        target = undefined;
      }
      if (target && (target.protocol === "http:" || target.protocol === "https:")) {
        router ??= createHostProxyRouter(options, dependencies.routingDeps);
        const extra = await router.resolve(target);
        if (disposed || generation !== requestGeneration) {
          throw new Error("Host API network transport has been disposed");
        }
        if (extra.kind !== "direct") {
          route = extra;
          extraLabel = describeExtraRoute(extra);
        }
      }
    }
    if (route.kind === "direct" && !options.caCertPath) {
      return globalThis.fetch(input as Parameters<typeof fetch>[0], init);
    }

    const routeKey =
      route.kind === "proxy"
        ? route.proxyUrl
        : route.kind === "socks"
          ? `${describeExtraRoute(route)}:${route.endpoint.username ?? ""}`
          : "direct";
    const dispatcherKey = `${route.kind}:${routeKey}:${options.caCertPath ?? ""}`;
    let dispatcherPromise = dispatcherPromises.get(dispatcherKey);
    if (!dispatcherPromise) {
      if (disposed) {
        throw new Error("Host API network transport has been disposed");
      }
      const dispatcherGeneration = generation;
      pendingDispatcherCreations += 1;
      dispatcherPromise = dispatcherFactory(route, options.caCertPath);
      dispatcherPromises.set(dispatcherKey, dispatcherPromise);
      void dispatcherPromise
        .then((dispatcher) => {
          if (
            (disposed || generation !== dispatcherGeneration) &&
            dispatcherPromises.get(dispatcherKey) === dispatcherPromise
          ) {
            dispatcherPromises.delete(dispatcherKey);
            const cleanupPromise = Promise.resolve(
              disposeMode === "close" ? dispatcher.close() : dispatcher.destroy(),
            ).catch(() => {});
            lateDisposePromises.push(cleanupPromise);
          }
        })
        .catch(() => {});
      const markDispatcherCreationDone = () => {
        pendingDispatcherCreations -= 1;
        if (pendingDispatcherCreations === 0) {
          resolveDispatcherCreations?.();
          resolveDispatcherCreations = undefined;
        }
      };
      void dispatcherPromise.then(markDispatcherCreationDone, markDispatcherCreationDone);
      dispatcherPromise.catch(() => {
        // set up/CA Waiting for temporary IO Failure only affects the current request; cleaning rejected dispatcher, Avoid the start of a competition
        // Keep the same path permanently locked away while still keeping the failure request fail-closed, Not to return to the direct link.
        if (dispatcherPromises.get(dispatcherKey) === dispatcherPromise) {
          dispatcherPromises.delete(dispatcherKey);
        }
      });
    }
    const dispatcher = await dispatcherPromise;
    if (disposed || generation !== requestGeneration) {
      throw new Error("Host API network transport has been disposed");
    }
    const send = () =>
      fetchWithDispatcher(
        input as unknown as string,
        {
          ...init,
          dispatcher,
        } as Omit<RequestInit, "dispatcher"> & { dispatcher: Dispatcher },
      );
    if (!extraLabel) return send();
    try {
      return await send();
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") throw error;
      const cause = (error as { cause?: unknown }).cause ?? error;
      const reason = cause instanceof Error ? cause.message : String(cause);
      throw new Error(
        reason.includes(extraLabel) ? reason : `Proxy ${extraLabel} failed: ${reason}`,
        { cause: error },
      );
    }
  };

  const startDispose = (mode: "close" | "destroy"): Promise<void> => {
    if (disposePromise) return disposePromise;
    disposed = true;
    generation += 1;
    disposeMode = mode;
    // dispatcher Can’t just be closed to cache, no Host owner: window/The Distance Host Connecting the pool after rebuilding and
    // keep-alive socket It may still survive. when released to the current single flight Promise Make a quick picture and make sure you are in the initial dispatcher
    // It will also be collected after completion; synchronized withdrawal destroy, Waiting for withdrawal close.
    const pendingDispatchers = [...dispatcherPromises.values()];
    dispatcherPromises.clear();
    if (pendingDispatcherCreations > 0) {
      dispatcherCreationsDone = new Promise<void>((resolve) => {
        resolveDispatcherCreations = resolve;
      });
    }
    disposePromise = (async () => {
      await Promise.allSettled(
        pendingDispatchers.map(async (dispatcherPromise) => {
          const dispatcher = await dispatcherPromise;
          if (mode === "close") {
            await dispatcher.close();
          } else {
            await dispatcher.destroy();
          }
        }),
      );
      await dispatcherCreationsDone;
      await Promise.all(lateDisposePromises);
    })();
    return disposePromise;
  };

  return {
    fetch,
    dispose() {
      void startDispose("destroy");
    },
    disposeAndWait() {
      return startDispose("close");
    },
  };
}

async function createDispatcher(
  route: Exclude<HostProxyRoute, { kind: "invalid" }>,
  caCertPath: string | undefined,
): Promise<Dispatcher> {
  const customCa = caCertPath ? await readFile(caCertPath, "utf8") : undefined;
  const ca = customCa ? mergeHostApiCaCertificates(customCa) : undefined;
  if (route.kind === "proxy") {
    return new ProxyAgent({
      uri: route.proxyUrl,
      proxyTls: ca ? { ca } : undefined,
      requestTls: ca ? { ca } : undefined,
    });
  }
  if (route.kind === "socks") {
    return new Agent({ connect: createSocks5Connector(route.endpoint, { ca }) });
  }
  return new Agent({ connect: ca ? { ca } : undefined });
}
