import { randomUUID } from "node:crypto";
import { Emitter, VSBuffer, SocketProtocol, ChannelServer, type ISocket } from "@orvlet/rpc";
import {
  IOrvletAgentService,
  createOrvletAgentConnectionScope,
  type ServiceCollection,
} from "@orvlet/services";

/**
 * Wrap process.stdin/stdout as an ISocket for RPC communication.
 * In stdio mode, stdout is reserved exclusively for RPC data.
 * All logging must go through stderr.
 */
export function wrapStdio(): ISocket {
  return wrapDuplexStreams(process.stdin, process.stdout);
}

/** An ISocket over any readable and writable pair: process stdio or a keeper connection. */
export function wrapDuplexStreams(
  input: NodeJS.ReadableStream & { destroy(): unknown },
  output: NodeJS.WritableStream & { writableNeedDrain?: boolean },
): ISocket {
  const onData = new Emitter<VSBuffer>();
  const onClose = new Emitter<void>();
  const onEnd = new Emitter<void>();

  input.on("data", (chunk: Buffer) => {
    onData.fire(VSBuffer.wrap(new Uint8Array(chunk)));
  });
  input.on("end", () => {
    onClose.fire();
    onEnd.fire();
  });
  input.on("error", () => {
    onClose.fire();
    onEnd.fire();
  });
  input.on("close", () => {
    onClose.fire();
    onEnd.fire();
  });

  return {
    onData: onData.event,
    onClose: onClose.event,
    onEnd: onEnd.event,
    write(buffer: VSBuffer) {
      output.write(Buffer.from(buffer.buffer));
    },
    end() {
      output.end();
    },
    drain() {
      return new Promise<void>((resolve) => {
        if (output.writableNeedDrain) {
          output.once("drain", resolve);
        } else {
          resolve();
        }
      });
    },
    dispose() {
      input.destroy();
    },
  };
}

export function createStdioServer(
  services: ServiceCollection,
  existingSocket?: ISocket,
  options?: { onStop?: () => void },
) {
  const socket = existingSocket ?? wrapStdio();
  const protocol = new SocketProtocol(socket);
  const channelServer = new ChannelServer(protocol, "stdio");
  const agentService = services.getOptional(IOrvletAgentService);
  const connectionScope = agentService
    ? createOrvletAgentConnectionScope(agentService, {
        connectionId: `server-stdio-${randomUUID()}`,
        clientMode: "desktop-continuous",
        role: "trusted-host-relay",
      })
    : undefined;
  services.exposeOnChannelServer(
    channelServer,
    connectionScope
      ? new Map([[IOrvletAgentService.channelName, connectionScope.service]])
      : new Map(),
  );
  let stopPromise: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (stopPromise) {
      return stopPromise;
    }

    // Take it off in sync protocol listener, You will be guaranteed that no new ones will be received from this moment service RPC;
    // connection scope After completion, the bottom floor is closed stdio.
    channelServer.dispose();
    options?.onStop?.();
    stopPromise = (async () => {
      try {
        await connectionScope?.dispose();
      } finally {
        socket.dispose();
      }
    })();
    return stopPromise;
  };
  socket.onClose(() => {
    void stop();
  });
  return { stop };
}
