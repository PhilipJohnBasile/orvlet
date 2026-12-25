import { RoomTurnApprovals } from "./room-turn-operation.js";
import {
  orvletPluginsCancelOperationParamsSchema,
  orvletWorkspaceCancelGenerateTextParamsSchema,
  type OrvletProtocolError,
  type OrvletProtocolMessage,
  type OrvletProtocolMethod,
  type OrvletProtocolRequest,
  type OrvletProtocolRequestId,
  type OrvletProtocolResponse,
} from "@orvlet/shared";
import type { BrowserControlPort } from "@orvlet/contracts";
import { ProtocolRuntimeResources } from "./runtime-resources.js";
import {
  isErrorResponse,
  isNotification,
  isRequest,
  isResponse,
  ProtocolRequestError,
  type ParamsSchema,
  parseParams,
  toProtocolError,
  type OrvletProtocolClientRequestOptions,
  type OrvletProtocolAgentDependencies,
  type OrvletProtocolAgentServerContext,
  type OrvletProtocolSessionRecord,
} from "./server-types.js";
import { createProtocolServerContext, attachProtocolServerServices } from "./server-initialization.js";
import type {
  OrvletProtocolOutboundMessage,
  OrvletProtocolPostResponseBatch,
  PendingClientRequest,
} from "./server-operation-contracts.js";
import {
  collectResidencySessionIds,
  getPluginOperationId,
  getOperationId,
} from "./server-operation-identity.js";
import { requestProtocolClient } from "./server-client-request.js";
import { dispatchProtocolRequest } from "./server-dispatch.js";
import { markRunningTurnsEndedForShutdown } from "./turn-interruption-shutdown.js";


export type { OrvletProtocolAgentDependencies, OrvletProtocolSessionRecord };





/** Early `workspace/cancelGenerateText` records kept at most (oldest dropped first). */
const EARLY_GENERATE_TEXT_CANCEL_LIMIT = 256;
/** An early cancel applies only to a request that starts within this time. */
const EARLY_GENERATE_TEXT_CANCEL_TTL_MS = 5 * 60_000;

export class OrvletProtocolAgentServer {
  private readonly runtimeResources: ProtocolRuntimeResources;
  private shutdownPromise?: Promise<void>;
  readonly browserControlPort: BrowserControlPort;
  private messageSink?: (message: OrvletProtocolOutboundMessage) => void;
  private clientDisconnectError?: Error;
  private readonly context: OrvletProtocolAgentServerContext;
  private readonly logger;
  private readonly pendingClientRequests = new Map<string, PendingClientRequest<unknown>>();
  private readonly pluginOperationControllers = new Map<string, AbortController>();
  private readonly workspaceGenerateTextControllers = new Map<string, AbortController>();
  /** Tool approvals of room turns in flight (specs/model-rooms.md). */
  private readonly roomTurnApprovals = new RoomTurnApprovals();
  /**
   * `workspace/cancelGenerateText` is dispatched as soon as it arrives (transport.ts), so it can reach
   * the agent before the request it cancels has started. Such early cancels are remembered here
   * (operationId -> expiry time) and applied when the request starts. Bounded and expiring so
   * cancels for requests that never arrive cannot accumulate.
   */
  private readonly earlyWorkspaceGenerateTextCancels = new Map<string, number>();
  /**
   * Isolate subscribe initial frames by JSON-RPC request id. The connection must be obtained first,
   * then the response line is written, and finally notifications are written in numeric order; must not rely on microtasks to guess the timing.
   */
  private readonly postResponseOutbox = new Map<
    OrvletProtocolRequestId,
    OrvletProtocolPostResponseBatch
  >();
  private nextClientRequestId = 1;

  constructor(deps: OrvletProtocolAgentDependencies) {
    this.runtimeResources = new ProtocolRuntimeResources(deps.createOrvletApp);
    const initialized = createProtocolServerContext(deps, this.runtimeResources, {
      notify: (notification) => this.messageSink?.(notification),
      requestClient: (method, params, resultSchema, options) =>
        this.requestClient(method, params, resultSchema, options),
    });
    this.context = initialized.context;
    this.logger = initialized.logger;
    this.browserControlPort = attachProtocolServerServices(this.context, deps);
  }

  /** Low-frequency sampler entry point; normally triggered by the operation lease release of each contract request. */
  rebalanceResidentSessions(): void {
    this.context.sessionResidentPool?.rebalance();
  }

  /**
   * The same 60s shot event store expiry:
   * a subagent child session has only one turn and does not wait for the next turn_started, so it can only be expired by time. Return the expiry count.
   */
  pruneSessionEventStores(nowMs: number = Date.now()): number {
    let evicted = 0;
    for (const record of this.context.sessions.values()) {
      evicted += record.eventStore.pruneTransientEvents?.(nowMs) ?? 0;
    }
    return evicted;
  }

  /** The same 60s release: release has terminated, with no subscribers and no record of a detached subagent child publisher. */
  pruneDetachedChildPublishers(nowMs: number = Date.now()): number {
    return this.context.v4Gateway?.pruneDetachedChildPublishers(nowMs) ?? 0;
  }

  /**
   * Diagnostic calculator; writes a local journal alongside the 60s resource sampling.
   * Read-only Map.size / Number length, does not touch session state; when the persistent event store does not provide getStats, returns 0.
   */
  collectMemoryDiagnostics(): Record<string, number> {
    let eventRows = 0;
    let eventEvicted = 0;
    let eventTransientRetained = 0;
    for (const record of this.context.sessions.values()) {
      const stats = record.eventStore.getStats?.();
      eventRows += stats?.events ?? 0;
      eventEvicted += stats?.evictedEvents ?? 0;
      eventTransientRetained += stats?.retainedTransient ?? 0;
    }
    const counters: Record<string, number> = {
      sessions: this.context.sessions.size,
      eventRows,
      eventEvicted,
      eventTransientRetained,
    };
    const v4 = this.context.v4Gateway?.collectMemoryDiagnostics();
    if (v4) {
      for (const [key, value] of Object.entries(v4)) {
        counters[`v4.${key}`] = value;
      }
    }
    return counters;
  }

  setNotificationSink(sink: (message: OrvletProtocolOutboundMessage) => void): void {
    this.runtimeResources.assertServing();
    this.clientDisconnectError = undefined;
    this.messageSink = sink;
  }

  disconnectClient(error: Error): void {
    this.clientDisconnectError = error;
    // After the connection is closed, the reverse request is unable to receive an answer, it must be terminated first pending,
    // Otherwise it is physically Session of handler will be blocked connection The closing process.
    const pendingRequests = new Set(this.pendingClientRequests.values());
    for (const pending of pendingRequests) {
      this.cleanupClientRequest(pending);
      pending.reject(error);
    }
  }

  /** Process resources are closed, no use will delete the product session/Published session.removed of session/close. */
  shutdown(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    // Running turns are marked Interrupted before anything aborts them (specs/interrupted-turns.md).
    this.shutdownPromise = markRunningTurnsEndedForShutdown(this.context)
      .catch(() => 0)
      .then(() => this.stopRuntime());
    return this.shutdownPromise;
  }

  private stopRuntime(): Promise<void> {
    const closing = this.runtimeResources.close();
    const error = new Error("Orvlet Protocol runtime stopping");
    this.disconnectClient(error);
    this.messageSink = undefined;
    this.clearPostResponseMessages();
    for (const controller of this.pluginOperationControllers.values()) controller.abort(error);
    for (const controller of this.workspaceGenerateTextControllers.values())
      controller.abort(error);
    for (const record of this.context.sessions.values()) {
      record.activeAbortController?.abort(error);
      try {
        record.unsubscribe?.();
      } catch {
        this.logger?.warn("Session unsubscribe failed during protocol shutdown", {
          event: "orvlet_protocol.session.unsubscribe.failed",
        });
      }
    }
    return closing;
  }

  /** app drain The limit is released after the end of the project; even if one app.close Hanging must also be done. */
  disposeProjections(): void {
    this.context.v4Gateway?.dispose();
    this.context.sessions.clear();
  }

  /** Once a sex take away request of post-response messages; duplicate take Return to the empty group. */
  takePostResponseMessages(requestId: OrvletProtocolRequestId): OrvletProtocolOutboundMessage[] {
    const batch = this.takePostResponseBatch(requestId);
    batch?.commit();
    return [...(batch?.messages ?? [])];
  }

  /** production NDJSON to complete batch; Only all write Success after rebounding commit. */
  takePostResponseBatch(requestId: OrvletProtocolRequestId): OrvletProtocolPostResponseBatch | null {
    const batch = this.postResponseOutbox.get(requestId) ?? null;
    this.postResponseOutbox.delete(requestId);
    return batch;
  }

  /** connection close / server dispose Release is not written yet initial frame and citation. */
  clearPostResponseMessages(): void {
    this.postResponseOutbox.clear();
  }

  async handleMessage(
    message: OrvletProtocolMessage,
  ): Promise<OrvletProtocolError | OrvletProtocolResponse | undefined> {
    this.runtimeResources.assertServing();
    if (isResponse(message)) {
      this.resolveClientRequest(message.id, message.result);
      return undefined;
    }
    if (isErrorResponse(message)) {
      this.rejectClientRequest(
        message.id,
        new ProtocolRequestError(message.error.code, message.error.message, message.error.data),
      );
      return undefined;
    }
    if (isRequest(message)) {
      return await this.handleRequest(message);
    }
    if (isNotification(message)) {
      this.logger?.debug("Orvlet Protocol notification ignored", {
        event: "orvlet_protocol.notification.ignored",
        method: message.method,
        module: "bootstrap.orvlet_protocol",
      });
    }
    return undefined;
  }

  private async handleRequest(
    request: OrvletProtocolRequest,
  ): Promise<OrvletProtocolError | OrvletProtocolResponse> {
    // request id can be reused after the previous request is completed; the new request cannot inherit the unconsumed old outbox.
    this.postResponseOutbox.delete(request.id);
    let releaseResidencyOperation: (() => void) | undefined;
    try {
      // subscribe hydration, workspace Configuration and resume All may be crossed await. If you only see
      // session The current state, sampler will be handler holding the old record Time to close it. process level lease
      // Cover the whole request; can be identified sessionIds Additional use for cold recovery door and LRU touch.
      releaseResidencyOperation = await this.context.sessionResidentPool?.acquireOperation(
        collectResidencySessionIds(request.params),
      );
      const result = await this.dispatchRequest(request);
      return this.ok(request.id, result);
    } catch (error) {
      this.postResponseOutbox.delete(request.id);
      const protocolError = toProtocolError(error);
      return this.fail(request.id, protocolError.code, protocolError.message, protocolError.data);
    } finally {
      releaseResidencyOperation?.();
    }
  }

  private async dispatchRequest(request: OrvletProtocolRequest) {
    return dispatchProtocolRequest({
      context: this.context,
      postResponseOutbox: this.postResponseOutbox,
      roomTurnApprovals: this.roomTurnApprovals,
      requireV4Gateway: () => this.requireV4Gateway(),
      withPluginOperationSignal: (input, run) => this.withPluginOperationSignal(input, run),
      cancelPluginOperation: (params) => this.cancelPluginOperation(params),
      withWorkspaceGenerateTextSignal: (input, run) =>
        this.withWorkspaceGenerateTextSignal(input, run),
      cancelWorkspaceGenerateText: (params) => this.cancelWorkspaceGenerateText(params),
    }, request);
  }

  private requireV4Gateway() {
    if (!this.context.v4Gateway) {
      throw new ProtocolRequestError(-32603, "v4 gateway is not initialized");
    }
    return this.context.v4Gateway;
  }

  private async withPluginOperationSignal<T>(
    request: OrvletProtocolRequest,
    run: (signal?: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const operationId = getPluginOperationId(request.params);
    if (!operationId) return await run();

    const controller = new AbortController();
    this.pluginOperationControllers.set(operationId, controller);
    try {
      return await run(controller.signal);
    } finally {
      if (this.pluginOperationControllers.get(operationId) === controller) {
        this.pluginOperationControllers.delete(operationId);
      }
    }
  }

  private cancelPluginOperation(rawParams: unknown) {
    const params = parseParams(orvletPluginsCancelOperationParamsSchema, rawParams);
    const controller = this.pluginOperationControllers.get(params.operationId);
    if (!controller) return { operationId: params.operationId, cancelled: false };
    // The cancellable ability to synchronize the plugin must be retained in V4 server; Only by operationId Closing the corresponding link.
    controller.abort();
    this.pluginOperationControllers.delete(params.operationId);
    return { operationId: params.operationId, cancelled: true };
  }

  private async withWorkspaceGenerateTextSignal<T>(
    request: OrvletProtocolRequest,
    run: (signal?: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const operationId = getOperationId(request.params);
    if (!operationId) return await run();

    if (this.workspaceGenerateTextControllers.has(operationId)) {
      // duplicate operationId cover the first request AbortController, This leads to the loss of the ability to cancel the first request.
      // active operationId must remain unique; after the request is completed finally It will be released and only after it is permitted to reuse.
      throw new ProtocolRequestError(
        -32600,
        `Workspace generate operation is already active: ${operationId}`,
      );
    }

    if (this.takeEarlyWorkspaceGenerateTextCancel(operationId)) {
      throw new DOMException("Workspace model request cancelled", "AbortError");
    }

    const controller = new AbortController();
    this.workspaceGenerateTextControllers.set(operationId, controller);
    try {
      return await run(controller.signal);
    } finally {
      if (this.workspaceGenerateTextControllers.get(operationId) === controller) {
        this.workspaceGenerateTextControllers.delete(operationId);
      }
    }
  }

  private cancelWorkspaceGenerateText(rawParams: unknown) {
    const params = parseParams(orvletWorkspaceCancelGenerateTextParamsSchema, rawParams);
    const controller = this.workspaceGenerateTextControllers.get(params.operationId);
    if (!controller) {
      // The request has not started yet (it may be queued behind a request that waits for a busy
      // model server). Remember the cancel so the request ends as soon as it starts.
      this.rememberEarlyWorkspaceGenerateTextCancel(params.operationId);
      return { operationId: params.operationId, cancelled: true };
    }
    controller.abort(new DOMException("Workspace model request cancelled", "AbortError"));
    this.workspaceGenerateTextControllers.delete(params.operationId);
    return { operationId: params.operationId, cancelled: true };
  }

  private rememberEarlyWorkspaceGenerateTextCancel(operationId: string): void {
    const now = Date.now();
    for (const [id, expiresAt] of this.earlyWorkspaceGenerateTextCancels) {
      if (expiresAt <= now) this.earlyWorkspaceGenerateTextCancels.delete(id);
    }
    while (this.earlyWorkspaceGenerateTextCancels.size >= EARLY_GENERATE_TEXT_CANCEL_LIMIT) {
      const oldest = this.earlyWorkspaceGenerateTextCancels.keys().next().value;
      if (oldest === undefined) break;
      this.earlyWorkspaceGenerateTextCancels.delete(oldest);
    }
    this.earlyWorkspaceGenerateTextCancels.set(operationId, now + EARLY_GENERATE_TEXT_CANCEL_TTL_MS);
  }

  private takeEarlyWorkspaceGenerateTextCancel(operationId: string): boolean {
    const expiresAt = this.earlyWorkspaceGenerateTextCancels.get(operationId);
    if (expiresAt === undefined) return false;
    this.earlyWorkspaceGenerateTextCancels.delete(operationId);
    return expiresAt > Date.now();
  }

  private ok(id: OrvletProtocolRequestId, result: unknown): OrvletProtocolResponse {
    return { id, result };
  }

  private fail(
    id: OrvletProtocolRequestId,
    code: number,
    message: string,
    data?: unknown,
  ): OrvletProtocolError {
    return { error: { code, data, message }, id };
  }

  private requestClient<T>(
    method: OrvletProtocolMethod,
    params: unknown,
    resultSchema: ParamsSchema<T>,
    options?: OrvletProtocolClientRequestOptions,
  ): Promise<T> {
    return requestProtocolClient({
      pendingClientRequests: this.pendingClientRequests,
      disconnectError: () => this.clientDisconnectError,
      sink: () => this.messageSink,
      nextRequestId: () => this.nextClientRequestId++,
      cleanupClientRequest: (pending) => this.cleanupClientRequest(pending),
    }, method, params, resultSchema, options);
  }

  private resolveClientRequest(id: OrvletProtocolRequestId, result: unknown): void {
    const key = String(id);
    const pending = this.pendingClientRequests.get(key);
    if (!pending) {
      return;
    }
    this.cleanupClientRequest(pending);
    try {
      pending.resolve(pending.resultSchema.parse(result));
    } catch (error) {
      pending.reject(
        error instanceof Error ? error : new Error(`Invalid response: ${pending.method}`),
      );
    }
  }

  private rejectClientRequest(id: OrvletProtocolRequestId, error: Error): void {
    const key = String(id);
    const pending = this.pendingClientRequests.get(key);
    if (!pending) {
      return;
    }
    this.cleanupClientRequest(pending);
    pending.reject(error);
  }

  private cleanupClientRequest<T>(pending: PendingClientRequest<T>): void {
    if (pending.timeout) {
      clearTimeout(pending.timeout);
    }
    if (pending.reannounceTimer) {
      clearTimeout(pending.reannounceTimer);
    }
    if (pending.abortHandler) {
      pending.signal?.removeEventListener("abort", pending.abortHandler);
    }
    for (const requestKey of pending.requestKeys) {
      this.pendingClientRequests.delete(requestKey);
    }
    pending.requestKeys.clear();
  }
}
