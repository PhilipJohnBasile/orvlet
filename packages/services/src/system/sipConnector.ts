// Local Host SIP connector (specs/sip-call-control-row1536.md, "Transport"): one user-configured SIP
// account on one registrar/outbound proxy, over UDP or TCP. It registers with digest
// authentication, answers incoming calls only after the local Accept decision, sends BYE and REFER
// for the local Hang up and approved transfer, and feeds every admitted SIP event into the Host's
// single SipCallController. The connector never decides a call transition itself: the controller
// does, and the connector only puts that decision on the wire.
//
// Incoming-request admission: a request is authenticated when it arrives from the configured server
// (the UDP source address and port, or the connector's own TCP connection to it) and its
// Request-URI carries this registration's random contact token. Anything else is refused as
// `unsigned-or-forged` and answered 403. There is no reconnect loop: a lost connection or failed
// registration is reported and the user connects again. Sockets and UDP retransmission live in
// sipTransport.ts, pure message builders in sipConnectorMessages.ts.
import { parseSipMessage, type SipApplyResult, type SipCallController } from "@orvlet/shared/sip-call-control";
import {
  SIP_ALLOW,
  buildSipRequest,
  dialogFromInvite,
  inDialogSipRequest,
  inactiveSdpAnswer,
  sipResponseTo,
  validateSipConnectorConfig,
  type SipConnectorConfig,
  type SipConnectorStatus,
  type SipDialog,
} from "./sipConnectorMessages.js";
import { SipTransport, type Peer } from "./sipTransport.js";
import { digestAuthorization, header, headerParam, headers, parseDigestChallenge, parseSipWire, randomToken, type SipMessage } from "./sipWire.js";

export type { SipConnectorConfig, SipConnectorEventRecord, SipConnectorPhase, SipConnectorStatus } from "./sipConnectorMessages.js";

const MAX_EVENTS = 20;

export function createSipConnector(options: {
  controller: SipCallController;
  config: SipConnectorConfig;
  onChange?: () => void;
  log?: (message: string) => void;
}) {
  validateSipConnectorConfig(options.config);
  const config = { ...options.config, server: options.config.server.trim() };
  const controller = options.controller;
  const t1 = config.t1Ms ?? 500;
  const domain = config.domain?.trim() || config.server;
  const contactUser = `orvlet-${randomToken(10)}`;
  const registerCallId = `${randomToken(12)}@orvlet`;
  const registerTag = randomToken(6);
  let registerCseq = 1;
  let status: SipConnectorStatus = { phase: "disconnected", events: [] };
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let nonceCount = 0;
  let dialog: SipDialog | undefined;
  let stopped = false;
  /** Responses already sent per server transaction (Via branch + method + CSeq), for retransmissions. */
  const sentResponses = new Map<string, string>();

  const log = (message: string) => options.log?.(`[sip] ${message}`);
  const setStatus = (next: Partial<SipConnectorStatus>) => {
    status = { ...status, ...next };
    options.onChange?.();
  };
  const record = (summary: string, result: { accepted: boolean; refusal?: string; state: string }) => {
    const event = { at: Date.now(), summary, accepted: result.accepted, ...(result.refusal ? { refusal: result.refusal } : {}), state: result.state };
    setStatus({ events: [...status.events, event].slice(-MAX_EVENTS) });
  };

  const transport = new SipTransport({
    transport: config.transport,
    t1,
    onMessage: (text, source, via) => onMessage(text, source, via),
    onFailure: (message) => fail(message),
  });
  const address = () => transport.local?.address ?? "127.0.0.1";
  const contactUri = () => `sip:${contactUser}@${address()}:${transport.local?.port ?? 0};transport=${config.transport}`;
  const via = () => `SIP/2.0/${config.transport.toUpperCase()} ${address()}:${transport.local?.port ?? 0};branch=z9hG4bK${randomToken(10)};rport`;
  /** UDP answers go to the request's source; TCP always uses the connection. */
  const sendTo = (text: string, peer: Peer) => transport.send(text, transport.isTcp ? undefined : peer);

  /** A request answered 401/407 is sent once more with digest credentials. */
  async function authenticatedRequest(make: (authorization?: [string, string]) => SipMessage): Promise<SipMessage> {
    const first = await transport.request(make());
    if (first.status !== 401 && first.status !== 407) return first;
    const challenge = parseDigestChallenge(header(first, first.status === 401 ? "www-authenticate" : "proxy-authenticate"));
    if (!challenge) return first;
    const probe = make();
    nonceCount += 1;
    const value = digestAuthorization({ challenge, method: probe.method!, uri: probe.uri!, username: config.authUsername ?? config.username, password: config.password, nonceCount });
    return transport.request(make([first.status === 401 ? "authorization" : "proxy-authorization", value]));
  }

  async function register(expires: number): Promise<number> {
    const aor = `sip:${config.username}@${domain}`;
    const answer = await authenticatedRequest((authorization) =>
      buildSipRequest("REGISTER", `sip:${domain}`, [
        ["via", via()],
        ["from", `<${aor}>;tag=${registerTag}`],
        ["to", `<${aor}>`],
        ["call-id", registerCallId],
        ["cseq", `${registerCseq++} REGISTER`],
        ["contact", `<${contactUri()}>;expires=${expires}`],
        ["expires", String(expires)],
        ["allow", SIP_ALLOW],
        ...(authorization ? [authorization] : []),
      ]),
    );
    if (answer.status !== 200) {
      throw new Error(answer.status === 401 || answer.status === 407 || answer.status === 403
        ? `The SIP server refused the credentials (${answer.status} ${answer.reason ?? ""}).`.trim()
        : `The SIP server answered REGISTER with ${answer.status} ${answer.reason ?? ""}.`.trim());
    }
    if (expires === 0) return 0;
    const ours = headers(answer, "contact").find((value) => value.includes(contactUser));
    const granted = Number(headerParam(ours, "expires") ?? header(answer, "expires") ?? expires);
    return Number.isFinite(granted) && granted > 0 ? granted : expires;
  }

  function scheduleRefresh(granted: number) {
    if (refreshTimer) clearTimeout(refreshTimer);
    setStatus({ registeredUntil: Date.now() + granted * 1000 });
    refreshTimer = transport.later(Math.max(5, Math.floor(granted * 0.8)) * 1000, () => {
      register(config.expiresSeconds ?? 300)
        .then(scheduleRefresh)
        .catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)));
    });
  }

  function fail(message: string) {
    if (stopped) return;
    log(`connector failed: ${message}`);
    setStatus({ phase: "failed", error: message });
    transport.close();
  }

  // ── Requests the server sends to this contact ─────────────────────────────────────────────

  const serverKey = (message: SipMessage) => `${headerParam(header(message, "via"), "branch") ?? ""}|${message.method}|${header(message, "cseq") ?? ""}`;

  function reply(message: SipMessage, source: Peer, text: string) {
    sentResponses.set(serverKey(message), text);
    if (sentResponses.size > 200) sentResponses.delete(sentResponses.keys().next().value!);
    sendTo(text, source);
  }

  function authenticated(message: SipMessage, via: Peer | "tcp"): boolean {
    const server = transport.server;
    const fromServer = via === "tcp" || (server !== undefined && via.address === server.address && via.port === server.port);
    return fromServer && /^sips?:([^@;]+)@/u.exec(message.uri ?? "")?.[1] === contactUser;
  }

  function apply(summary: string, sipText: string): SipApplyResult {
    let result: SipApplyResult;
    try {
      result = controller.applyEvent(parseSipMessage(sipText), true);
    } catch (error) {
      result = { accepted: false, refusal: "out-of-order", state: controller.state, label: controller.label, notice: error instanceof Error ? error.message : String(error) };
    }
    record(summary, result);
    return result;
  }

  function refuse(message: SipMessage, source: Peer, result: SipApplyResult) {
    if (result.refusal === "unknown-call") return reply(message, source, sipResponseTo(message, 481, "Call/Transaction Does Not Exist"));
    if (message.method === "INVITE" && result.refusal === "out-of-order") return reply(message, source, sipResponseTo(message, 486, "Busy Here"));
    return reply(message, source, sipResponseTo(message, 403, "Forbidden"));
  }

  /** Sends the INVITE's final response; on UDP repeats it until ACK (T1 doubling to T2, 64·T1). */
  function finish(statusCode: number, reason: string, extra: Array<[string, string]> = [], body = "") {
    const active = dialog;
    if (!active || active.finalResponse) return;
    active.finalResponse = sipResponseTo(active.invite, statusCode, reason, extra, body, active.localTag);
    sendTo(active.finalResponse, active.inviteSource);
    if (transport.isTcp) return;
    let interval = t1;
    let elapsed = 0;
    const tick = () => {
      if (active.confirmed) return;
      if (elapsed >= 64 * t1) {
        log("no ACK for the final INVITE response; ending the dialog");
        active.terminated = true;
        return;
      }
      sendTo(active.finalResponse!, active.inviteSource);
      elapsed += interval;
      interval = Math.min(interval * 2, transport.t2);
      transport.later(interval, tick);
    };
    transport.later(interval, tick);
  }

  function onRequest(message: SipMessage, text: string, source: Peer, via: "tcp" | Peer) {
    const valid = authenticated(message, via);
    const method = message.method!;
    if (method === "ACK") {
      if (valid && dialog && header(message, "call-id") === dialog.callId) dialog.confirmed = true;
      return;
    }
    if (!valid) {
      record(method, { accepted: false, refusal: "unsigned-or-forged", state: controller.state });
      reply(message, source, sipResponseTo(message, 403, "Forbidden"));
      return;
    }
    if (method === "OPTIONS") return reply(message, source, sipResponseTo(message, 200, "OK", [["allow", SIP_ALLOW]]));
    if (!["INVITE", "CANCEL", "BYE", "NOTIFY", "REFER"].includes(method)) return reply(message, source, sipResponseTo(message, 501, "Not Implemented"));
    const fragment = method === "NOTIFY" ? /SIP\/2\.0\s+(\d{3})/u.exec(message.body) : null;
    // Provisional transfer progress: acknowledged, no state change.
    if (fragment && Number(fragment[1]) < 200) return reply(message, source, sipResponseTo(message, 200, "OK"));
    const result = apply(method, text);
    if (!result.accepted) {
      if (result.refusal !== "duplicate") return refuse(message, source, result);
      // A retransmitted request gets the response it already got (RFC 3261 §17.2).
      const previous = sentResponses.get(serverKey(message)) ?? (method === "INVITE" ? dialog?.finalResponse : undefined);
      if (previous) sendTo(previous, source);
      return;
    }
    switch (method) {
      case "INVITE":
        dialog = dialogFromInvite(message, source, randomToken(6));
        reply(message, source, sipResponseTo(message, 100, "Trying"));
        reply(message, source, sipResponseTo(message, 180, "Ringing", [["contact", `<${contactUri()}>`]], "", dialog.localTag));
        return;
      case "CANCEL":
        reply(message, source, sipResponseTo(message, 200, "OK"));
        finish(487, "Request Terminated");
        return;
      case "BYE":
        if (dialog) dialog.terminated = true;
        reply(message, source, sipResponseTo(message, 200, "OK"));
        return;
      case "NOTIFY":
        reply(message, source, sipResponseTo(message, 200, "OK"));
        if (result.state === "transferred") void leaveTransferredCall();
        return;
      default:
        // A remote REFER is a proposal shown to the user; Orvlet hands the call off only after the
        // local approval, with its own REFER. The remote request itself is declined.
        reply(message, source, sipResponseTo(message, 603, "Decline", [["reason", 'SIP;cause=603;text="Approve the transfer in Orvlet"']]));
    }
  }

  function onMessage(text: string, source: Peer, via: "tcp" | Peer) {
    let message: SipMessage;
    try {
      message = parseSipWire(text);
    } catch {
      return;
    }
    if (message.method) return onRequest(message, text, source, via);
    const method = transport.settle(message);
    if (method === "REFER" && message.status === 202) apply(`${message.status} REFER`, text);
  }

  /** BYE inside the dialog; resolves whether the far end answered it with 2xx. */
  async function bye(active: SipDialog): Promise<{ confirmed: boolean; error?: string }> {
    try {
      const answer = await transport.request(inDialogSipRequest(active, "BYE", [], via(), contactUri()));
      return { confirmed: (answer.status ?? 0) >= 200 && (answer.status ?? 0) < 300 };
    } catch (error) {
      return { confirmed: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * After a completed transfer the transferor leaves the call (RFC 5589 §6): Orvlet sends BYE on its
   * own leg, then the controller's hang-up moves "Transferred" to "Call ended".
   */
  async function leaveTransferredCall() {
    const active = dialog;
    if (!active || active.terminated) return;
    active.terminated = true;
    const { confirmed } = await bye(active);
    record(confirmed ? "BYE after transfer" : "BYE after transfer (unconfirmed)", controller.hangUp());
  }

  return {
    status(): SipConnectorStatus {
      return status;
    },

    async start(): Promise<SipConnectorStatus> {
      stopped = false;
      setStatus({ phase: "connecting", server: `${config.server}:${config.port}`, transport: config.transport, username: config.username });
      try {
        await transport.open(config.server, config.port);
        const granted = await register(config.expiresSeconds ?? 300);
        setStatus({ phase: "registered" });
        delete status.error;
        scheduleRefresh(granted);
        log(`registered ${config.username} via ${config.transport} for ${granted} s`);
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
      }
      return status;
    },

    /** Local Accept: the controller decides; on success the 200 OK goes on the wire. */
    accept(): SipApplyResult {
      const result = controller.acceptCall();
      if (result.accepted) finish(200, "OK", [["contact", `<${contactUri()}>`]], inactiveSdpAnswer(address()));
      return result;
    },

    reject(): SipApplyResult {
      const result = controller.rejectCall();
      if (result.accepted) finish(603, "Decline");
      return result;
    },

    /**
     * Local Hang up. Before the call is answered it declines the INVITE; after, it sends BYE and
     * waits for its final response (UDP retransmissions within 64·T1). The visible state is ended
     * either way; `confirmed` says whether the far end answered the BYE.
     */
    async hangUp(): Promise<SipApplyResult & { confirmed?: boolean }> {
      const before = controller.state;
      const result = controller.hangUp();
      const active = dialog;
      if (!result.accepted || !active || active.terminated) return result;
      active.terminated = true;
      if (before === "ringing" && !active.finalResponse) {
        finish(603, "Decline");
        return { ...result, confirmed: true };
      }
      const outcome = await bye(active);
      return outcome.confirmed
        ? { ...result, confirmed: true }
        : { ...result, confirmed: false, notice: `The call is ended here; the far end did not confirm${outcome.error ? `: ${outcome.error}` : "."}` };
    },

    /** Approved transfer: the controller checks the target; on success Orvlet sends REFER. */
    async transfer(target: string): Promise<SipApplyResult> {
      const result = controller.approveTransfer(target);
      if (!result.accepted || !dialog || dialog.terminated) return result;
      const referTo = target.trim().startsWith("sip") ? target.trim() : `sip:${target.trim()}@${domain}`;
      const current = () => ({ ...result, state: controller.state, label: controller.label });
      try {
        const extra: Array<[string, string]> = [["refer-to", `<${referTo}>`], ["referred-by", `<sip:${config.username}@${domain}>`]];
        const answer = await transport.request(inDialogSipRequest(dialog, "REFER", extra, via(), contactUri()));
        if (answer.status !== 202) return { ...current(), notice: `The far end refused the transfer (${answer.status} ${answer.reason ?? ""}).`.trim() };
        return current();
      } catch (error) {
        return { ...current(), notice: error instanceof Error ? error.message : String(error) };
      }
    },

    /** Unregisters (best effort, bounded) and closes the sockets. */
    async stop(): Promise<void> {
      if (stopped) return;
      if (status.phase === "registered") {
        await Promise.race([register(0).catch(() => 0), new Promise((resolve) => setTimeout(resolve, 2000))]);
      }
      stopped = true;
      if (refreshTimer) clearTimeout(refreshTimer);
      transport.close();
      setStatus({ phase: "disconnected" });
      delete status.registeredUntil;
    },

    /** Test seam: the contact token this registration carries. */
    contactUser,
  };
}

export type SipConnector = ReturnType<typeof createSipConnector>;
