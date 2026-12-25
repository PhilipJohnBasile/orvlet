import { ConversationV4GatewaySessionsIndexMethods } from "./v4-gateway-leaf-sessions-index.js";
import type { V4SubscribeDispatchResult } from "./v4-gateway-leaf-types.js";
import { WorkspaceConfigPublisher } from "./workspace-config-publisher.js";
import {
  type WorkspaceConfigState,
  type WorkspaceConfigTopicFrame,
  parseWorkspaceConfigTopic,
  v4ConversationSubscribeParamsSchema,
} from "@orvlet/shared/orvlet-protocol-v4";


export abstract class ConversationV4GatewayWorkspaceConfigMethods extends ConversationV4GatewaySessionsIndexMethods {

  /**
   * workspace-config Subscribe to: Subscribe to workspace The configuration directory (and conversation subscribe side by side,
   * the same RPC Method of topic Subscription: At the time of subscription, the host’s coat pulls the current configuration as seeds.
   */
  override async subscribeWorkspaceConfig(
    rawParams: unknown,
  ): Promise<V4SubscribeDispatchResult<WorkspaceConfigTopicFrame>> {
    const dispatch = await this.subscribeWorkspaceConfigReserved(rawParams);
    dispatch.commit();
    return dispatch;
  }

  override async subscribeWorkspaceConfigReserved(
    rawParams: unknown,
  ): Promise<V4SubscribeDispatchResult<WorkspaceConfigTopicFrame>> {
    const params = v4ConversationSubscribeParamsSchema.parse(rawParams);
    const workspaceId = parseWorkspaceConfigTopic(params.topic);
    if (workspaceId === null) {
      throw new Error(`Not a workspace-config topic: ${params.topic}`);
    }
    const publisher = await this.ensureConfigPublisher(workspaceId);
    const result = publisher.subscribeReserved(params.connectionId, params.base);
    try {
      return this.subscribeDispatch(
        {
          subscriptionId: result.subscriptionId,
          mode: result.mode,
          logEpoch: publisher.logEpoch,
        },
        result.reservation,
        () => this.flushConfig(workspaceId),
      );
    } catch (error) {
      // and sessions-index The same atomic boundary: encode failed = subscribe not yet admission.
      result.rollback();
      throw error;
    }
  }

  /**
   * Configurate the directory to publish the entrance (Host in provider registry Applications / workspace after the change of the call,
   * Directly carry the well-built directory, don’t turn back to the host, avoid repeating buildWorkspaceState The temporary app The cost).
   * conflation in publisher Not changed (not changed) publisher The time synchronizes building an empty seed
   * publisher Keep up to date, the subsequent subscribers according to this get full snapshot.
   */
  override publishWorkspaceConfig(workspaceId: string, state: WorkspaceConfigState): void {
    if (this.disposed) return;
    let publisher = this.configPublishers.get(workspaceId);
    if (!publisher) {
      publisher = new WorkspaceConfigPublisher(
        workspaceId,
        this.createLogEpoch(`workspace-config/${workspaceId}`),
        this.now,
      );
      this.configPublishers.set(workspaceId, publisher);
    }
    try {
      if (publisher.publish(state)) this.flushConfig(workspaceId);
    } catch (error) {
      this.host.onError?.("v4.workspaceConfig.publish", error);
    }
  }

  protected override async pullWorkspaceConfig(workspaceId: string): Promise<WorkspaceConfigState | null> {
    if (!this.host.getWorkspaceConfig) return null;
    return (await this.host.getWorkspaceConfig(workspaceId)) ?? null;
  }

  /** Building/Take something workspace of config publisher; At the time of construction, the host’s coat pulls the current catalogue as seeds. */
  protected override async ensureConfigPublisher(workspaceId: string): Promise<WorkspaceConfigPublisher> {
    const existing = this.configPublishers.get(workspaceId);
    if (existing) return existing;
    const publisher = new WorkspaceConfigPublisher(
      workspaceId,
      this.createLogEpoch(`workspace-config/${workspaceId}`),
      this.now,
    );
    const seed = await this.pullWorkspaceConfig(workspaceId).catch((error) => {
      this.host.onError?.("v4.workspaceConfig.seed", error);
      return null;
    });
    if (seed) publisher.publish(seed);
    // await The joint subscription may have been registered with workspace publisher → First to register.
    const raced = this.configPublishers.get(workspaceId);
    if (raced) return raced;
    this.configPublishers.set(workspaceId, publisher);
    return publisher;
  }

  /** Give some workspace config publisher push unsent incremental frames to every subscriber. */
  protected override flushConfig(workspaceId: string, onlyConnectionId?: string): void {
    const publisher = this.configPublishers.get(workspaceId);
    if (!publisher) return;
    for (const subscriptionId of publisher.subscriptionIds()) {
      const connectionId = publisher.connectionIdForSubscription(subscriptionId);
      if (
        connectionId === null ||
        this.pausedConnections.has(connectionId) ||
        (onlyConnectionId !== undefined && connectionId !== onlyConnectionId)
      ) {
        continue;
      }
      const reservation = publisher.reserveFlush(subscriptionId);
      if (!reservation) continue;
      try {
        this.emitReservation(reservation);
      } catch (error) {
        this.host.onError?.("v4.workspaceConfig.emit", error);
      }
    }
  }
}
