// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Local Host Fake-IP TUN Proxy (`198.18.0.0/15`) Opt-In SSRF Guard & Anthropic
 * `WebSearch` Server-Tool Routing Service
 * (specs/council-r2-wave-b3-service-wiring.md, ledger row #3384).
 */
import { createCipheriv, randomBytes, randomUUID } from "node:crypto";
import {
  resolveWebSearchBackendForRequest, resolveWorkspaceKey, validateWebSearchBaseUrl,
  type OrvletWebSearchBackendResponse, type TraceId, type WebSearchBackendId, type WebSearchSettings,
} from "@orvlet/shared";
import {
  localWebSearchTool, planPageFetch, translateWebSearchResponse, type FakeIpMapping,
} from "@orvlet/shared/wave-a/websearch-bridge-and-live-switch";
import { createServiceDescriptor } from "#src/descriptors.js";
import { createServiceLogger, type ServiceLogger } from "#src/logger/serviceLogger.js";
import type { WorkspaceScope } from "./sessionImportGuardService.js";

const DEFAULT_HTTP_TIMEOUT_MS = 5_000;
export type FakeIpProxyKind = "clash" | "sing-box" | "custom";

export interface FakeIpProxyPolicy {
  readonly enabled: boolean;
  readonly proxyKind?: FakeIpProxyKind;
  readonly proxyId?: string;
  readonly enforcesPublicUpstream: boolean;
}

export interface WebSearchWorkspacePolicy {
  readonly localModel: boolean;
  readonly optedIn: boolean;
  readonly airGapped: boolean;
  readonly backend?: WebSearchBackendId;
  readonly searxngUrl?: string;
  readonly providerId?: string;
  readonly backendBaseUrl?: string;
  readonly fakeIpProxy: FakeIpProxyPolicy;
}

export interface WebSearchWorkspacePolicyPatch {
  readonly localModel?: boolean;
  readonly optedIn?: boolean;
  readonly airGapped?: boolean;
  readonly backend?: WebSearchBackendId;
  readonly searxngUrl?: string;
  readonly providerId?: string;
  readonly backendBaseUrl?: string;
  readonly fakeIpProxy?: Partial<FakeIpProxyPolicy>;
}

export interface FakeIpObservation {
  readonly proxyId: string;
  readonly proxyKind?: FakeIpProxyKind;
  readonly fakeAddresses: readonly string[];
  readonly enforcesPublicUpstream: boolean;
}

export interface PlanSafePageFetchParams {
  readonly url: string;
  readonly resolution?: { readonly hostname: string; readonly addresses: readonly string[] };
  readonly fakeIpObservation?: FakeIpObservation;
  readonly traceId?: TraceId;
}

export type SafePageFetchPlan =
  | { readonly kind: "direct"; readonly url: string; readonly pinnedAddresses: readonly string[] }
  | { readonly kind: "proxy"; readonly url: string; readonly proxyId: string };

export interface PlanSafePageFetchResult {
  readonly workspaceKey: string;
  readonly fakeIpOptedIn: boolean;
  readonly plan: SafePageFetchPlan;
}

export type AdmittedWebSearchRequest = ReturnType<ReturnType<typeof localWebSearchTool>["admit"]>;
export type TranslatedWebSearchResponse = ReturnType<typeof translateWebSearchResponse>;

export interface LocalSearchResultItem {
  readonly url: string;
  readonly title?: string;
  readonly snippet?: string;
  readonly pageAge?: string;
}

export interface LocalSearchBackendOutput {
  readonly query: string;
  readonly results: readonly LocalSearchResultItem[];
}

export interface OpenSearchSessionResult {
  readonly sessionId: string;
  readonly workspaceKey: string;
  readonly tool: ReturnType<typeof localWebSearchTool>["tool"];
}

export interface ExecuteWebSearchTurnResult {
  readonly workspaceKey: string;
  readonly request: AdmittedWebSearchRequest;
  readonly serverResult: TranslatedWebSearchResponse["serverResult"];
  readonly modelResult: TranslatedWebSearchResponse["modelResult"];
}

export type LocalSearchExecutor = (
  request: AdmittedWebSearchRequest,
  backend: Extract<OrvletWebSearchBackendResponse, { readonly ok: true }>,
) => Promise<LocalSearchBackendOutput>;

export interface IWebSearchBridgeService {
  configureWorkspacePolicy(scope: WorkspaceScope, patch: WebSearchWorkspacePolicyPatch, traceId?: TraceId): Promise<WebSearchWorkspacePolicy>;
  getWorkspacePolicy(scope: WorkspaceScope): Promise<WebSearchWorkspacePolicy>;
  planSafePageFetch(scope: WorkspaceScope, params: PlanSafePageFetchParams): Promise<PlanSafePageFetchResult>;
  openSearchSession(scope: WorkspaceScope, declaration: unknown, traceId?: TraceId): Promise<OpenSearchSessionResult>;
  executeSearchTurn(sessionId: string, block: unknown, traceId?: TraceId): Promise<ExecuteWebSearchTurnResult>;
  closeSearchSession(sessionId: string): Promise<boolean>;
  dispose(): void;
}

export const IWebSearchBridgeService = createServiceDescriptor<IWebSearchBridgeService>("council:web-search-bridge");

export interface WebSearchBridgeServiceOptions {
  readonly resolveDns?: (hostname: string) => Promise<readonly string[]>;
  readonly loadCredential?: (key: string) => Promise<string | null>;
  readonly loadProviderSearchUrl?: (providerId: string) => Promise<string | undefined>;
  readonly searchExecutor?: LocalSearchExecutor;
  readonly fetch?: typeof globalThis.fetch;
  readonly requestTimeoutMs?: number;
  readonly sealLocalContent?: (item: Readonly<{ url: string; title?: string; snippet?: string }>) => string;
  readonly logger?: ServiceLogger;
}

interface SearchSessionState {
  readonly sessionId: string;
  readonly workspaceKey: string;
  readonly bridge: ReturnType<typeof localWebSearchTool>;
}

const DEFAULT_POLICY: WebSearchWorkspacePolicy = Object.freeze({
  localModel: false,
  optedIn: false,
  airGapped: true,
  fakeIpProxy: Object.freeze({ enabled: false, enforcesPublicUpstream: false }),
});

function createDefaultSealer(): (item: Readonly<{ url: string; title?: string; snippet?: string }>) => string {
  const key = randomBytes(32);
  return (item) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(item), "utf8"), cipher.final()]);
    return `${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${ciphertext.toString("base64url")}`;
  };
}

function toPolicyInput(policy: WebSearchWorkspacePolicy) {
  return { localModel: policy.localModel, optedIn: policy.optedIn, airGapped: policy.airGapped, backend: policy.backend };
}

function normalizeUrlHostname(rawUrl: string): string {
  return new URL(rawUrl).hostname.replace(/^\[|\]$/gu, "").replace(/\.$/u, "").toLowerCase();
}

function buildSearchSettings(policy: WebSearchWorkspacePolicy): WebSearchSettings {
  return {
    ...(policy.backend ? { backend: policy.backend } : {}),
    ...(policy.searxngUrl ? { searxngUrl: policy.searxngUrl } : {}),
    ...(policy.providerId ? { providerId: policy.providerId } : {}),
  };
}

async function executeHttpLocalSearch(
  request: AdmittedWebSearchRequest,
  backend: Extract<OrvletWebSearchBackendResponse, { readonly ok: true }>,
  baseUrlOverride: string | undefined,
  fetchImpl: typeof globalThis.fetch,
  timeoutMs: number,
): Promise<LocalSearchBackendOutput> {
  const baseUrl = backend.baseUrl ?? baseUrlOverride;
  if (!baseUrl) {
    throw new Error(`Configured search backend '${backend.backend}' requires a local base URL or custom executor.`);
  }
  const urlProblem = validateWebSearchBaseUrl(baseUrl);
  if (urlProblem) throw new Error(urlProblem);

  const headers: Record<string, string> = { accept: "application/json" };
  if (backend.apiKey) headers.authorization = `Bearer ${backend.apiKey}`;

  let targetUrl: URL;
  let init: RequestInit;
  if (backend.backend === "searxng") {
    targetUrl = new URL("/search", baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
    targetUrl.searchParams.set("q", request.input.query);
    targetUrl.searchParams.set("format", "json");
    init = { method: "GET", headers, signal: AbortSignal.timeout(timeoutMs), redirect: "error" };
  } else {
    targetUrl = new URL(baseUrl);
    init = {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        query: request.input.query,
        ...(request.input.allowed_domains ? { allowed_domains: request.input.allowed_domains } : {}),
        ...(request.input.blocked_domains ? { blocked_domains: request.input.blocked_domains } : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    };
  }

  const response = await fetchImpl(targetUrl.href, init);
  if (!response.ok) throw new Error(`Local search backend '${backend.backend}' returned HTTP ${response.status}.`);
  const body = (await response.json()) as { readonly results?: readonly Record<string, unknown>[] };
  const rawResults = Array.isArray(body?.results) ? body.results : [];
  const results: LocalSearchResultItem[] = [];
  for (const row of rawResults) {
    if (!row || typeof row !== "object" || typeof row.url !== "string") continue;
    const title = typeof row.title === "string" ? row.title : undefined;
    const snippet = typeof row.snippet === "string" ? row.snippet : typeof row.content === "string" ? row.content : undefined;
    const pageAge = typeof row.pageAge === "string" ? row.pageAge : typeof row.publishedDate === "string" ? row.publishedDate : undefined;
    results.push({
      url: row.url,
      ...(title !== undefined ? { title } : {}),
      ...(snippet !== undefined ? { snippet } : {}),
      ...(pageAge !== undefined ? { pageAge } : {}),
    });
  }
  return { query: request.input.query, results };
}

export class WebSearchBridgeService implements IWebSearchBridgeService {
  private readonly policies = new Map<string, WebSearchWorkspacePolicy>();
  private readonly sessions = new Map<string, SearchSessionState>();
  private readonly resolveDns?: (hostname: string) => Promise<readonly string[]>;
  private readonly loadCredential: (key: string) => Promise<string | null>;
  private readonly loadProviderSearchUrl?: (providerId: string) => Promise<string | undefined>;
  private readonly searchExecutor?: LocalSearchExecutor;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly requestTimeoutMs: number;
  private readonly sealLocalContent: (item: Readonly<{ url: string; title?: string; snippet?: string }>) => string;
  private readonly logger: ServiceLogger;
  private disposed = false;

  constructor(options: WebSearchBridgeServiceOptions = {}) {
    this.resolveDns = options.resolveDns;
    this.loadCredential = options.loadCredential ?? (async () => null);
    this.loadProviderSearchUrl = options.loadProviderSearchUrl;
    this.searchExecutor = options.searchExecutor;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.requestTimeoutMs = Math.max(100, options.requestTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS);
    this.sealLocalContent = options.sealLocalContent ?? createDefaultSealer();
    this.logger = options.logger ?? createServiceLogger("WebSearchBridgeService");
  }

  async configureWorkspacePolicy(
    scope: WorkspaceScope,
    patch: WebSearchWorkspacePolicyPatch,
    traceId?: TraceId,
  ): Promise<WebSearchWorkspacePolicy> {
    this.assertActive();
    const workspaceKey = resolveWorkspaceKey(scope);
    const current = this.policies.get(workspaceKey) ?? DEFAULT_POLICY;
    const nextFakeIp: FakeIpProxyPolicy = Object.freeze({
      enabled: patch.fakeIpProxy?.enabled ?? current.fakeIpProxy.enabled,
      enforcesPublicUpstream: patch.fakeIpProxy?.enforcesPublicUpstream ?? current.fakeIpProxy.enforcesPublicUpstream,
      ...(patch.fakeIpProxy?.proxyKind ?? current.fakeIpProxy.proxyKind ? { proxyKind: patch.fakeIpProxy?.proxyKind ?? current.fakeIpProxy.proxyKind } : {}),
      ...(patch.fakeIpProxy?.proxyId ?? current.fakeIpProxy.proxyId ? { proxyId: patch.fakeIpProxy?.proxyId ?? current.fakeIpProxy.proxyId } : {}),
    });
    const next: WebSearchWorkspacePolicy = Object.freeze({
      localModel: patch.localModel ?? current.localModel,
      optedIn: patch.optedIn ?? current.optedIn,
      airGapped: patch.airGapped ?? current.airGapped,
      ...(patch.backend ?? current.backend ? { backend: patch.backend ?? current.backend } : {}),
      ...(patch.searxngUrl ?? current.searxngUrl ? { searxngUrl: patch.searxngUrl ?? current.searxngUrl } : {}),
      ...(patch.providerId ?? current.providerId ? { providerId: patch.providerId ?? current.providerId } : {}),
      ...(patch.backendBaseUrl ?? current.backendBaseUrl ? { backendBaseUrl: patch.backendBaseUrl ?? current.backendBaseUrl } : {}),
      fakeIpProxy: nextFakeIp,
    });
    this.policies.set(workspaceKey, next);
    this.logger.info(traceId, `Updated WebSearch policy '${workspaceKey}' (optedIn=${next.optedIn}, airGapped=${next.airGapped}, backend=${next.backend ?? "none"}, fakeIpOptIn=${next.fakeIpProxy.enabled})`);
    return next;
  }

  async getWorkspacePolicy(scope: WorkspaceScope): Promise<WebSearchWorkspacePolicy> {
    return this.policies.get(resolveWorkspaceKey(scope)) ?? DEFAULT_POLICY;
  }

  async planSafePageFetch(scope: WorkspaceScope, params: PlanSafePageFetchParams): Promise<PlanSafePageFetchResult> {
    this.assertActive();
    const workspaceKey = resolveWorkspaceKey(scope);
    const policy = this.policies.get(workspaceKey) ?? DEFAULT_POLICY;
    const hostname = params.resolution?.hostname ?? normalizeUrlHostname(params.url);
    const addresses = params.resolution?.addresses ?? (this.resolveDns ? await this.resolveDns(hostname) : []);

    let proxyMapping: FakeIpMapping | undefined;
    if (policy.fakeIpProxy.enabled && params.fakeIpObservation) {
      const obs = params.fakeIpObservation;
      if (!policy.fakeIpProxy.enforcesPublicUpstream || !obs.enforcesPublicUpstream) {
        throw new Error("Fake-IP TUN proxy must enforce public upstream resolution.");
      }
      if (policy.fakeIpProxy.proxyId && obs.proxyId !== policy.fakeIpProxy.proxyId) {
        throw new Error("Fake-IP TUN proxy identity mismatch.");
      }
      if (policy.fakeIpProxy.proxyKind && obs.proxyKind && obs.proxyKind !== policy.fakeIpProxy.proxyKind) {
        throw new Error("Fake-IP TUN proxy kind mismatch.");
      }
      proxyMapping = { proxyId: obs.proxyId, hostname, fakeAddresses: obs.fakeAddresses, enforcesPublicUpstream: true };
    }

    const plan = planPageFetch(params.url, { hostname, addresses }, proxyMapping);
    this.logger.info(params.traceId, `Planned page fetch '${workspaceKey}' (kind=${plan.kind}, fakeIpOptIn=${policy.fakeIpProxy.enabled})`);
    return Object.freeze({ workspaceKey, fakeIpOptedIn: policy.fakeIpProxy.enabled, plan });
  }

  async openSearchSession(scope: WorkspaceScope, declaration: unknown, traceId?: TraceId): Promise<OpenSearchSessionResult> {
    this.assertActive();
    const workspaceKey = resolveWorkspaceKey(scope);
    const policy = this.policies.get(workspaceKey) ?? DEFAULT_POLICY;
    const bridge = localWebSearchTool(toPolicyInput(policy), declaration);
    const sessionId = randomUUID();
    this.sessions.set(sessionId, { sessionId, workspaceKey, bridge });
    this.logger.info(traceId, `Opened local WebSearch session '${sessionId}' for '${workspaceKey}' (backend=${policy.backend ?? "none"})`);
    return Object.freeze({ sessionId, workspaceKey, tool: bridge.tool });
  }

  async executeSearchTurn(sessionId: string, block: unknown, traceId?: TraceId): Promise<ExecuteWebSearchTurnResult> {
    this.assertActive();
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Unknown WebSearch session '${sessionId}'.`);
    const currentPolicy = this.policies.get(session.workspaceKey) ?? DEFAULT_POLICY;
    const request = session.bridge.admit(toPolicyInput(currentPolicy), block);

    const backendResolution = await resolveWebSearchBackendForRequest({
      settings: buildSearchSettings(currentPolicy),
      loadCredential: this.loadCredential,
      ...(this.loadProviderSearchUrl ? { loadProviderSearchUrl: this.loadProviderSearchUrl } : {}),
    });
    if (!backendResolution.ok) throw new Error(backendResolution.errorMessage);

    const output = this.searchExecutor
      ? await this.searchExecutor(request, backendResolution)
      : await executeHttpLocalSearch(request, backendResolution, currentPolicy.backendBaseUrl, this.fetchImpl, this.requestTimeoutMs);

    const translated = translateWebSearchResponse(request, { tool_use_id: request.id, output }, this.sealLocalContent);
    this.logger.info(traceId, `Executed local WebSearch '${request.id}' for '${session.workspaceKey}' (backend=${request.backend}, results=${translated.serverResult.content.length})`);
    return Object.freeze({ workspaceKey: session.workspaceKey, request, serverResult: translated.serverResult, modelResult: translated.modelResult });
  }

  async closeSearchSession(sessionId: string): Promise<boolean> {
    return this.sessions.delete(sessionId);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sessions.clear();
    this.policies.clear();
  }

  private assertActive(): void {
    if (this.disposed) throw new Error("WebSearchBridgeService has been disposed.");
  }
}

export function createWebSearchBridgeService(options: WebSearchBridgeServiceOptions = {}): WebSearchBridgeService {
  return new WebSearchBridgeService(options);
}
