// Local Host-owned SIP call-control adapter surface (specs/sip-call-control-row1536.md): one
// SipCallController per Host. Remote events arrive as plain SIP text plus a hex HMAC signature,
// verified here with the user's own shared secret (ORVLET_SIP_SHARED_SECRET); with no secret
// configured every event is refused as unsigned-or-forged. The SIP connector (sipConnector.ts)
// starts only on the user's Connect with their own SIP account; importing this module opens nothing.
import {
  SipCallController,
  parseSipMessage,
  type SipApplyResult,
  type SipCallState,
} from "@orvlet/shared/sip-call-control";
import { verifySipEvent } from "@orvlet/shared/sip-call-control-node";
import { createSipConnector, type SipConnector, type SipConnectorConfig, type SipConnectorStatus } from "./sipConnector.js";

export interface SipCallView {
  state: SipCallState;
  label: string;
  callId?: string;
  configured: boolean;
  /** The SIP account connection, when the user connected one. */
  connection: SipConnectorStatus;
}

export type { SipConnectorConfig, SipConnectorStatus };

export type SipLocalDecision = "accept" | "reject" | "hang-up" | "approve-transfer" | "revoke";

export const SIP_SECRET_ENV = "ORVLET_SIP_SHARED_SECRET";

export function createSipCallAccess(options: { env?: NodeJS.ProcessEnv; sharedSecret?: string; log?: (message: string) => void } = {}) {
  const env = options.env ?? process.env;
  const secret = options.sharedSecret ?? env[SIP_SECRET_ENV]?.trim() ?? "";
  const controller = new SipCallController();
  let connector: SipConnector | undefined;

  function view(): SipCallView {
    return {
      state: controller.state,
      label: controller.label,
      ...(controller.callId ? { callId: controller.callId } : {}),
      configured: secret.length > 0,
      connection: connector?.status() ?? { phase: "disconnected", events: [] },
    };
  }

  return {
    view,
    /** Admit one signed remote SIP message. A parse failure is refused without state change. */
    ingest(message: string, signature: string): SipApplyResult {
      let event;
      try {
        event = parseSipMessage(message);
      } catch {
        return { accepted: false, refusal: "unsigned-or-forged", state: controller.state, label: controller.label };
      }
      return controller.applyEvent(event, verifySipEvent(event, signature, secret));
    },
    /**
     * Registers the user's own SIP account (one at a time). A previous connection is unregistered
     * first. The password is held in memory for this connection only and never logged or stored.
     */
    async connect(config: SipConnectorConfig): Promise<SipCallView> {
      await connector?.stop();
      connector = createSipConnector({ controller, config, ...(options.log ? { log: options.log } : {}) });
      await connector.start();
      return view();
    },
    async disconnect(): Promise<SipCallView> {
      await connector?.stop();
      return view();
    },
    async decide(decision: SipLocalDecision, transferTarget?: string): Promise<SipApplyResult> {
      // With a registered connection the decision also goes on the wire; the controller still
      // owns the transition either way.
      const live = connector?.status().phase === "registered" ? connector : undefined;
      switch (decision) {
        case "accept":
          return live ? live.accept() : controller.acceptCall();
        case "reject":
          return live ? live.reject() : controller.rejectCall();
        case "hang-up":
          return live ? live.hangUp() : controller.hangUp();
        case "approve-transfer":
          return live ? live.transfer(transferTarget ?? "") : controller.approveTransfer(transferTarget ?? "");
        case "revoke":
          controller.revoke();
          return { accepted: true, state: controller.state, label: controller.label, notice: "SIP admission revoked on this Host." };
      }
    },
  };
}
