import { EXTENSION_ALLOWLIST_BUILT_IN_MCP_SERVERS } from "@orvlet/shared/extension-allowlist";
import { loadManagedRequirements } from "@orvlet/shared/managed-requirements-node";
import { restrictedProfileMcpRefusal } from "@orvlet/shared/restricted-profile";
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";
import { effectiveMcpServerSandbox, prepareMcpStdioSpawn } from "./stdio-sandbox.js";
import { resolve } from "node:path";
import { ClientCredentialsProvider, PrivateKeyJwtProvider, computeScopeUnion, SSEClientTransport, StreamableHTTPClientTransport, type AuthProvider, type OAuthClientProvider } from "@modelcontextprotocol/client";
import type { McpServerConfig, McpServerStatus } from "@orvlet/contracts";
import { readMcpOAuthSignInConsent, type McpServerFailureKind } from "@orvlet/shared";
import { buildMcpStdioEnv, createMcpTransportFetch } from "./network.js";
import { createCredentialKeyPrefix, resolveAuthorizationCodeOAuthConfig, type McpOAuthRuntimeOptions } from "./oauth.js";
import { createSignInConsentRequiredError, type InteractiveAuthorizationTrigger } from "./oauth-errors.js";
import { MCP_OAUTH_AUTHORIZATION_TRANSACTION_TTL_MS, runMcpInteractiveAuthorization, type McpInteractiveAuthorizationOutcome } from "./oauth-interactive.js";
import { type SharedOrvletCredentialStore } from "../auth/shared-credentials.js";
import { loadCredentialPair } from "./oauth-credentials.js";
import { resolveDefaultMcpOAuthCredentialStore } from "./oauth-host-store.js";
import { createMcpOAuthTokenProvider } from "./oauth-provider.js";
import { ProcessTreeStdioClientTransport } from "./stdio-transport.js";
import { McpTimeoutError } from "./timeout.js";
import type { McpClient, McpTransport, AuthorizationCodeOAuthConfig } from "./adapter-types.js";
import { createOAuthAuthorizationStatus, getStdioTransportPid } from "./adapter-values.js";
import { McpAdapterProcesses } from "./adapter-processes.js";

/** Longest stderr tail a failed status carries (specs/mcp-fix-with-agent.md). */
const MCP_STDERR_TAIL_MAX_CHARS = 2_000;

export abstract class McpAdapterAuthorization extends McpAdapterProcesses {
  protected override async runInteractiveOAuthAuthorization(input: {
    config: Extract<McpServerConfig, { type: "http" | "sse" }>;
    generation: number;
    name: string;
    oauthConfig: AuthorizationCodeOAuthConfig;
    serverUrl: string;
    signal: AbortSignal;
    trigger: InteractiveAuthorizationTrigger;
  }): Promise<McpInteractiveAuthorizationOutcome> {
    // specs/mcp-oauth-storage.md, "Sign-in consent": with "ask" (or any unrecognized value) nothing
    // below runs (no discovery, dynamic client registration, PKCE verifier, callback listener or authorization URL).
    if (readMcpOAuthSignInConsent(input.oauthConfig) === "ask") {
      this.logger?.info("MCP OAuth sign-in waits for the user's consent", {
        event: "mcp.oauth.authorization.consent_required",
        mcpServerName: input.name,
        status: "waiting",
      });
      return { status: "failed", error: createSignInConsentRequiredError(input.name) };
    }
    try {
      const oauthOptions = this.createAuthorizationCodeOAuthOptions(
        input.config,
        input.name,
        input.generation,
      );
      const credentialStore = oauthOptions?.credentialStore ?? this.resolveCredentialStore();
      const keyPrefix = createCredentialKeyPrefix(input.name, input.serverUrl, input.oauthConfig);
      // 403 step-up The final scope must be config ∪ token.scope ∪ challenge
      // It is a combination, only with challenge scope When re-licensed, the authorized server may recover the previously granted on a new request scope,
      // The next request to change one challenge again 403, Re-autorized ping-pong forming. token response of scope Permit a lack
      // (RFC 6749 §3.3), It was stated in the configuration scope It must be clearly integrated, not only to see token to reappear.
      let requestedScope: string | undefined = input.oauthConfig.scope;
      if (input.trigger.requiredScope) {
        const currentPair = await loadCredentialPair(credentialStore, keyPrefix);
        requestedScope = computeScopeUnion(
          input.oauthConfig.scope,
          currentPair?.tokens?.scope,
          input.trigger.requiredScope,
        );
      }
      return await runMcpInteractiveAuthorization({
        adapterInstanceId: this.adapterInstanceId,
        config: input.oauthConfig,
        credentialStore,
        fetchFn: createMcpTransportFetch({ env: this.env, network: this.network }),
        // 403 step-up: requiredScope is present token scope Strictly over-setting time refresh cannot expand
        // (RFC 6749 §6), must be re-autorized, otherwise new scope They will be thrown down and again 403.
        ...(input.trigger.reason === "insufficient_scope" ? { forceReauthorization: true } : {}),
        keyPrefix,
        logger: this.logger,
        ...(oauthOptions?.onAuthorizationRequired
          ? { onAuthorizationRequired: oauthOptions.onAuthorizationRequired }
          : {}),
        ...(oauthOptions?.openAuthorizationUrl
          ? { openAuthorizationUrl: oauthOptions.openAuthorizationUrl }
          : {}),
        ...(requestedScope ? { requestedScope } : {}),
        ...(input.trigger.resourceMetadataUrl
          ? { resourceMetadataUrl: new URL(input.trigger.resourceMetadataUrl) }
          : {}),
        serverName: input.name,
        serverUrl: input.serverUrl,
        signal: input.signal,
        transactionTtlMs: MCP_OAUTH_AUTHORIZATION_TRANSACTION_TTL_MS,
      });
    } catch (error) {
      // The return type of this method has been modeled as a failure to compile outcome. The past credential load,
      // authz lease or follower callback The unusual is naked reject, surrounded failConnection, stayed
      // status=connecting + rejected record.connecting, and give connectConfiguredServers The whole group failed.
      this.logger?.warn("MCP OAuth authorization orchestration failed", {
        error: error instanceof Error ? error.message : String(error),
        errorName: error instanceof Error ? error.name : "unknown",
        event: "mcp.oauth.authorization.orchestration_failed",
        mcpServerName: input.name,
        status: "failed",
      });
      return { status: "failed", error };
    }
  }

  protected override async failConnection(input: {
    client?: McpClient;
    config: McpServerConfig;
    connectDurationMs?: number;
    error: unknown;
    failureKind?: McpServerFailureKind;
    generation: number;
    getRecentStderr?: () => string | undefined;
    listToolsDurationMs?: number;
    name: string;
    startedAt: number;
    transport?: McpTransport;
  }): Promise<McpServerStatus> {
    const {
      client,
      config,
      connectDurationMs,
      error,
      failureKind: fallbackFailureKind,
      generation,
      getRecentStderr,
      listToolsDurationMs,
      name,
      startedAt,
      transport,
    } = input;
    const message = error instanceof Error ? error.message : String(error);
    const responseDiagnostic = this.connectionDiagnosticByServer.get(name);
    this.connectionDiagnosticByServer.delete(name);
    const failureKind =
      responseDiagnostic?.failureKind ??
      (error instanceof McpTimeoutError && fallbackFailureKind !== "tool_list_failed"
        ? "connection_timeout"
        : undefined) ??
      fallbackFailureKind ??
      "connection_failed";
    const recentStderr = getRecentStderr?.();
    const missingExecutable = failureKind === "process_start_failed" && message === "Connection closed" &&
      /^sandbox-exec: execvp\(\) of .* failed: No such file or directory$/mu.test(recentStderr ?? "");
    const displayMessage = responseDiagnostic?.serverRequestId
      ? `${message} - ${responseDiagnostic.serverRequestId}`
      : missingExecutable ? "MCP server spawn failed: executable not found" : message;
    const status = this.createStatus(config, "failed", {
      error: displayMessage,
      failureKind,
      ...(responseDiagnostic?.serverRequestId
        ? { serverRequestId: responseDiagnostic.serverRequestId }
        : {}),
      // Already sanitized by the stdio logger; shown only in Fix with agent (specs/mcp-fix-with-agent.md).
      ...(recentStderr ? { stderrTail: recentStderr.slice(-MCP_STDERR_TAIL_MAX_CHARS) } : {}),
    });
    const mcpTransportPid = getStdioTransportPid(transport);
    await this.closeClientAndTransport(name, client, transport);
    if (!this.isCurrentConnection(name, generation)) {
      return this.records.get(name)?.status ?? status;
    }
    this.records.set(name, { config, status, tools: [] });
    this.logger?.warn("MCP server connection failed", {
      ...this.connectionContext,
      connectDurationMs,
      durationMs: Date.now() - startedAt,
      error: displayMessage,
      event: "mcp.server.failed",
      listToolsDurationMs,
      mcpServerName: name,
      ...(mcpTransportPid != null ? { mcpTransportPid } : {}),
      status: "failed",
      ...(recentStderr ? { stderr: recentStderr } : {}),
      transport: config.type,
    });
    return status;
  }

  protected override async createTransport(
    config: McpServerConfig,
    serverName: string,
    generation: number,
    _oauthAuthorizationTimeoutMs?: number,
    workingDirectory?: string,
    signal?: AbortSignal,
  ): Promise<{ transport: McpTransport }> {
    const managed = await loadManagedRequirements((this.env ? { env: this.env } : {}));
    // Restricted profile (specs/restricted-profile.md): a server without a connector exception is
    // never started or contacted, built-in servers included.
    const restricted = restrictedProfileMcpRefusal(managed.restrictedProfile, serverName);
    if (restricted) throw new Error(restricted);
    if (config.type === "stdio") {
      // specs/mcp-sandbox.md: the server's own sandbox, clamped to the administrator's requirements.
      // A server the restricted profile lets start (a connector exception) keeps its own sandbox:
      // the exception exists so that it can reach its service.
      const store = this.sandboxStore();
      const requirements = managed.administrator !== undefined ? managed.administrator : managed.requirements;
      // Orvlet's own servers are exempt from the administrator's default and default private-state
      // wrapper (e.g. apple_data and computer-use need macOS TCC/AppleEvents), like the allowlist.
      const isBuiltIn = EXTENSION_ALLOWLIST_BUILT_IN_MCP_SERVERS.has(serverName);
      const configured =
        !config.sandbox && isBuiltIn
          ? undefined
          : effectiveMcpServerSandbox(config.sandbox, requirements);
      // Work offline (specs/offline-mode.md): a sandboxed server gets no network; an unsandboxed one
      // is wrapped by the process's offline guard (or inside Seatbelt when private-state guarded).
      const offline = currentOfflineModeState()?.isOffline() === true;
      const sandbox =
        configured && offline
          ? { ...configured, network: "off" as const }
          : configured;
      const root = workingDirectory ?? this.workingDirectory;
      const sandboxScope = {
        ...(root ? { workspaceRoot: root } : {}),
        ...(this.workspaceIdentity ? { workspaceIdentity: this.workspaceIdentity } : {}),
      };
      const workspaceSandboxState =
        !isBuiltIn
          ? await store.resolve(sandboxScope).catch(() => undefined)
          : undefined;
      const privateStateGuard =
        !sandbox && !isBuiltIn && workspaceSandboxState?.privateStateGuard !== false;
      const denyReadEntries = !isBuiltIn ? workspaceSandboxState?.policy.denyRead : undefined;
      const spawn = await prepareMcpStdioSpawn({
        command: config.command,
        args: config.args ?? [],
        sandbox,
        ...(root ? { workspaceRoot: root } : {}),
        privateStateGuard,
        ...(denyReadEntries?.length ? { denyReadEntries } : {}),
        offline,
        ...(this.env ? { env: this.env } : {}),
        enforcement: () => store.detectEnforcement(),
        bubblewrapPath: () => store.getBubblewrapPath(),
      });
      if (spawn.sandboxMode) {
        this.logger?.info("MCP server runs in the command sandbox", {
          ...this.connectionContext,
          event: "mcp.server.sandboxed",
          mcpServerName: serverName,
          mode: spawn.sandboxMode,
          network: sandbox?.network ?? "off",
          writableFolderCount: sandbox?.writableFolders?.length ?? 0,
        });
      }
      return {
        transport: new ProcessTreeStdioClientTransport({
          command: spawn.command,
          args: spawn.args,
          cwd: config.cwd
            ? resolve(workingDirectory ?? this.workingDirectory ?? process.cwd(), config.cwd)
            : (workingDirectory ?? this.workingDirectory),
          // Inherited variables follow the workspace's shell environment policy; the server's own
          // env (explicit configuration) is added afterwards and kept.
          env: {
            ...buildMcpStdioEnv({
              env: this.env,
              network: this.network,
              environmentPolicy: await this.resolveEnvironmentPolicy(workingDirectory),
            }),
            ...config.env,
          },
          stderr: "pipe",
        }),
      };
    }

    const fetch = createMcpTransportFetch({
      env: this.env,
      network: this.network,
    });
    if (config.type === "http") {
      return {
        transport: new StreamableHTTPClientTransport(new URL(config.url), {
          // Under the official identification path authProvider must be undefined: not falling OAuth The proof,
          // I don’t think so localhost Returns server, 401/403 No permission process.
          authProvider: this.createOAuthClientProvider(serverName, config),
          fetch,
          requestInit: config.headers ? { headers: config.headers } : undefined,
        }),
      };
    }

    return {
      transport: new SSEClientTransport(new URL(config.url), {
        authProvider: this.createOAuthClientProvider(serverName, config),
        fetch,
        requestInit: config.headers ? { headers: config.headers } : undefined,
      }),
    };
  }

  protected override createOAuthClientProvider(
    serverName: string,
    config: McpServerConfig,
  ): AuthProvider | OAuthClientProvider | undefined {
    if (config.type === "stdio") return undefined;
    const authorizationCodeOAuthConfig = resolveAuthorizationCodeOAuthConfig(config);
    if (authorizationCodeOAuthConfig) {
      return createMcpOAuthTokenProvider({
        config: authorizationCodeOAuthConfig,
        credentialStore: this.resolveCredentialStore(),
        fetchFn: createMcpTransportFetch({ env: this.env, network: this.network }),
        keyPrefix: createCredentialKeyPrefix(serverName, config.url, authorizationCodeOAuthConfig),
        ...(this.logger ? { logger: this.logger } : {}),
        serverName,
        serverUrl: config.url,
      });
    }
    if (config.oauth?.type === "client_credentials") {
      const clientName = config.oauth.clientName ?? `${this.clientName}-${serverName}`;
      if (config.oauth.privateKey !== undefined && config.oauth.algorithm) {
        const jwtOptions = {
          clientId: config.oauth.clientId,
          privateKey: config.oauth.privateKey,
          algorithm: config.oauth.algorithm,
          clientName,
          ...(config.oauth.jwtLifetimeSeconds !== undefined
            ? { jwtLifetimeSeconds: config.oauth.jwtLifetimeSeconds }
            : {}),
          ...(config.oauth.scope !== undefined ? { scope: config.oauth.scope } : {}),
        };
        return config.oauth.expectedIssuer
          ? new PrivateKeyJwtProvider({ ...jwtOptions, expectedIssuer: config.oauth.expectedIssuer })
          : new PrivateKeyJwtProvider(jwtOptions);
      }
      if (!config.oauth.clientSecret) {
        throw new Error(
          `MCP server ${serverName} client_credentials OAuth requires clientSecret or privateKey with algorithm`,
        );
      }
      const secretOptions = {
        clientId: config.oauth.clientId,
        clientName,
        clientSecret: config.oauth.clientSecret,
        ...(config.oauth.scope !== undefined ? { scope: config.oauth.scope } : {}),
      };
      return config.oauth.expectedIssuer
        ? new ClientCredentialsProvider({
            ...secretOptions,
            expectedIssuer: config.oauth.expectedIssuer,
          })
        : new ClientCredentialsProvider(secretOptions);
    }
    return undefined;
  }

  protected override resolveCredentialStore(): SharedOrvletCredentialStore {
    // specs/mcp-oauth-storage.md: an injected store (the desktop Host), else the Keychain-keyed one.
    this.credentialStore ??=
      this.mcpOAuth?.credentialStore ?? resolveDefaultMcpOAuthCredentialStore(this.env);
    return this.credentialStore;
  }

  protected override createAuthorizationCodeOAuthOptions(
    config: McpServerConfig,
    serverName: string,
    generation: number,
    oauthAuthorizationTimeoutMs?: number,
  ): McpOAuthRuntimeOptions | undefined {
    if (config.type === "stdio") return this.mcpOAuth;
    return {
      ...this.mcpOAuth,
      authorizationTimeoutMs: oauthAuthorizationTimeoutMs ?? this.mcpOAuth?.authorizationTimeoutMs,
      onAuthorizationRequired: async (context) => {
        this.updateCurrentRecordStatus(serverName, generation, {
          authorization: createOAuthAuthorizationStatus(context),
          status: "connecting",
        });
        await this.mcpOAuth?.onAuthorizationRequired?.(context);
      },
    };
  }


}
