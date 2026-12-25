import { hostIncomingMessageSchema } from "@orvlet/shared/validation";

interface CloseableTransferredPort {
  close(): void;
}

interface HostIncomingMessageEventLike {
  data: unknown;
  ports: readonly CloseableTransferredPort[];
}

function closeTransferredPort(port: CloseableTransferredPort | undefined): void {
  try {
    port?.close();
  } catch {
    // Rejection cleanup is best effort; close failures must not mask the original schema/initialization errors.
  }
}

/** When the schema is invalid, the transferred port is no longer used by ChannelServer and must be closed. */
export function parseHostIncomingMessageEvent(
  event: HostIncomingMessageEventLike,
): ReturnType<typeof hostIncomingMessageSchema.safeParse> {
  // After a clean pnpm install, zod will be located in @orvlet/shared's private node_modules; export the function.
  // Depending on the return type,.d.ts It is a non-transplanted private property ZodSafeParseResult The path.
  const result = hostIncomingMessageSchema.safeParse(event.data);
  if (!result.success) {
    for (const port of event.ports) closeTransferredPort(port);
  }
  return result;
}

/** AttachServicePort earlier than activeServices Reject and close when ready, avoid the remote RPC permanently pending. */
export function rejectUnavailableAttachedServicePort(
  port: CloseableTransferredPort,
  servicesReady: boolean,
): boolean {
  if (servicesReady) return false;
  closeTransferredPort(port);
  return true;
}
