import { MessagePortProtocol, ChannelClient } from "@orvlet/rpc";
import type { IServiceAccessor } from "@orvlet/services";
import { RemoteServiceAccess } from "./remoteServiceAccess.js";
import { isRendererProductionBuild } from "./rendererLoggingEnv.js";

function logMessagePortDebug(message: string): void {
  // In production builds, renderer connection logs are not emitted, avoiding synchronous console overhead from window startup and reconnect paths.
  if (isRendererProductionBuild()) {
    return;
  }
  console.log(message);
}

export interface MessagePortServiceConnection {
  services: IServiceAccessor;
  dispose: (reason?: Error) => void;
}

/**
 * Create a MessagePort service connection with an explicit lifecycle.
 *
 * A scoped remote session must release both ChannelClient and the underlying port at the same time;
 * otherwise stale attachments on the RPC cannot settle and will keep occupying the parent.
 */
export function createMessagePortServiceConnection(
  port: MessagePort,
): MessagePortServiceConnection {
  logMessagePortDebug("[messageport] creating protocol and client...");
  const protocol = new MessagePortProtocol(port);
  const client = new ChannelClient(protocol);
  client.onDidInitialize(() => {
    logMessagePortDebug("[messageport] ChannelClient received Initialize from server");
  });
  logMessagePortDebug("[messageport] client created, waiting for Initialize...");

  const services = new RemoteServiceAccess(client);
  let disposed = false;
  return {
    services,
    dispose: (reason?: Error) => {
      if (disposed) {
        return;
      }
      disposed = true;
      client.dispose(reason);
      protocol.disconnect();
    },
  };
}

/**
 * Connect to a service through MessagePort.
 *
 * In the desktop model, utilityProcess (or a main-process-side agent) exposes ChannelServer
 * over MessagePort, and the renderer creates a ChannelClient connection through this function.
 */
export function connectViaMessagePort(port: MessagePort): IServiceAccessor {
  return createMessagePortServiceConnection(port).services;
}
