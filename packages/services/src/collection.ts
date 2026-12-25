import { ProxyChannel, type CancellationToken, type IChannelServer, type IServerChannel } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared";
import type { ServiceDescriptor } from "./descriptors.js";

const HOST_ONLY_SCHEDULED_METHODS = new Set([
  "prepareScheduledTask", "queryScheduledPrompt", "queryScheduledPromptCompletion", "admitScheduledPrompt", "rejectScheduledPrompt",
]);

/**
 * ServiceCollection — Service Registration Center
 *
 * The server is used to register the service instances and automatically exposed to ChannelServer.
 */
export class ServiceCollection {
  private readonly _services = new Map<string, unknown>();

  register<T>(descriptor: ServiceDescriptor<T>, instance: T): this {
    this._services.set(descriptor.channelName, instance);
    return this;
  }

  get<T>(descriptor: ServiceDescriptor<T>): T {
    const instance = this._services.get(descriptor.channelName);
    if (!instance) {
      throw new Error(`Service not registered: ${descriptor.channelName}`);
    }
    return instance as T;
  }

  getOptional<T>(descriptor: ServiceDescriptor<T>): T | undefined {
    return this._services.get(descriptor.channelName) as T | undefined;
  }

  /** All registered services are automatically exposed to channel */
  exposeOnChannelServer(
    server: IChannelServer,
    overrides: ReadonlyMap<string, unknown> = new Map(),
  ): void {
    for (const [channelName, instance] of this._services) {
      const exposed = overrides.get(channelName) ?? instance;
      const channel = ProxyChannel.fromService(exposed as Record<string, unknown>);
      // Overrides cannot expose Host-owned reservation and admission operations over any RPC transport.
      const rpcChannel: IServerChannel = channelName === ServiceChannels.OrvletTask ? {
        ...channel,
        call<T>(context: string, command: string, args?: unknown, cancellationToken?: CancellationToken): Promise<T> {
          if (HOST_ONLY_SCHEDULED_METHODS.has(command)) {
            return Promise.reject(new Error("fault.scheduled.hostOnly: Scheduled delivery is available only to its owning Host."));
          }
          return channel.call<T>(context, command, args, cancellationToken);
        },
      } : channel;
      server.registerChannel(channelName, rpcChannel);
    }
  }
}
