import { ConversationV4GatewayEventIngestion1Methods } from "./v4-gateway-leaf-event-ingestion-1.js";


export abstract class ConversationV4GatewayEventIngestion2Methods extends ConversationV4GatewayEventIngestion1Methods {

  protected override releaseDetachedChild(childId: string): void {
    this.host.onDebug?.(`release detached live child publisher session=${childId}`);
    this.cleanupSessionRuntime(childId, { clearCommandInbox: false, notifyIndexRemoved: false });
  }
}
