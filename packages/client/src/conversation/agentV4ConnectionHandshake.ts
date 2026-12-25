// each RPC service proxy matches one attachment; hello/clientHello only once, for all of them
// conversation/sessions-index transport shares this Promise, avoiding repeating the first subscription.
import type { IOrvletAgentService } from "@orvlet/services";
import {
  V4_WIRE_PROTOCOL_VERSION,
  helloMessageSchema,
  type HelloMessage,
} from "@orvlet/shared/orvlet-protocol-v4";
import { getV4ClientId } from "./commandFactory.js";

type AgentV4HandshakeService = Pick<
  IOrvletAgentService,
  "helloConversationV4" | "initializeConversationV4"
>;

const handshakes = new WeakMap<object, Promise<HelloMessage>>();
export function ensureAgentV4ConnectionHandshake(
  service: AgentV4HandshakeService,
): Promise<HelloMessage> {
  const key = service as object;
  const existing = handshakes.get(key);
  if (existing) return existing;

  const handshake = (async () => {
    const hello = helloMessageSchema.parse(await service.helloConversationV4());
    await service.initializeConversationV4({
      kind: "clientHello",
      protocolVersion: V4_WIRE_PROTOCOL_VERSION,
      // handshake and commandFactory each created a per-page clientId facade
      // does not verify whether the command envelope belongs to the bound client. Reuse the persisted V4 clientId.
      clientId: getV4ClientId(),
      clientKind: hello.clientMode === "desktop-continuous" ? "desktop" : "web",
      appVersion: "unknown",
      capabilities: { workspaceHookReviewUi: true },
    });
    return hello;
  })();
  handshakes.set(key, handshake);
  void handshake.catch(() => {
    if (handshakes.get(key) === handshake) handshakes.delete(key);
  });
  return handshake;
}
