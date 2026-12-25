// Chat-scoped phone control on the Local Host (specs/orvlet-engine-tensorfold-rows-1702-1706.md,
// row 1706): the UI-facing contract. The Host owns the durable phone-local lock and the grant.
import {
  ServiceChannels,
  type PhoneControlAllowRequest,
  type PhoneControlConversationView,
} from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

/** A local conversation; a remote workspace identity is refused. */
export interface PhoneControlTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  sessionId: string;
}

export interface IPhoneControlService {
  /** The conversation's durable lock and active grant. */
  getConversation(target: PhoneControlTarget): Promise<PhoneControlConversationView>;
  /** `adb devices -l` through the user's own adb; never installs or starts anything else. */
  listAndroidDevices(): Promise<{ ok: true; devices: Array<{ serial: string; state: string; model?: string }> } | { ok: false; error: string }>;
  /** Android 11+ Wireless debugging: `adb pair` (one-time code on stdin, never stored), then `adb connect`. */
  pairAndroidWireless(request: {
    host: string;
    pairingPort: number;
    connectionPort: number;
    pairingCode: string;
  }): Promise<{ ok: true; serial: string } | { ok: false; error: string }>;
  /**
   * Allow this chat: a 15-minute / 40-action grant on the chosen device, only for a local
   * conversation whose current model runs on this Mac. Durably locks the conversation and closes
   * its runtime so the next turn starts with the phone tool and the local-only policy.
   */
  allowChat(target: PhoneControlTarget, request: PhoneControlAllowRequest): Promise<{ ok: true; view: PhoneControlConversationView } | { ok: false; error: string }>;
  /** Ends the grant; the conversation stays phone-local. */
  disconnectChat(target: PhoneControlTarget): Promise<PhoneControlConversationView>;
}

export const IPhoneControlService = createServiceDescriptor<IPhoneControlService>(ServiceChannels.PhoneControl);
