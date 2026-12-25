// specs/orvlet-engine-lan-sharing.md, "Network peer and second-device check (ledger row 534)".
// After Stop sharing, a peer on a path that carries no TCP resets (a VM reaching this Mac's en0
// address through vmnet) only sees a timeout, and a timeout alone cannot tell "nothing listens"
// from "the path is down". The probe closes that gap with a positive observation: the test binds
// its own listener on the exact address and port the share used (which only succeeds once the
// engine has released it), and the peer's request to the share's URL must then be answered by that
// listener with a per-run marker, from the same peer address the engine's client list named. So
// the peer's path to the address and port is live and what answers there is no longer the engine.
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";

export interface AfterStopPortProbe {
  /** Per-run text the probe answers with; never the key. */
  readonly marker: string;
  /** Remote addresses of requests the probe received (IPv4-mapped prefixes removed). */
  readonly remotes: string[];
  close(): Promise<void>;
}

/** Binds a plain HTTP listener on the share's address and port; rejects (e.g. EADDRINUSE) while anything still holds it. */
export function startAfterStopPortProbe(address: string, port: number): Promise<AfterStopPortProbe> {
  const marker = `orvlet-row534-after-stop-probe-${randomBytes(8).toString("hex")}`;
  const remotes: string[] = [];
  const server: Server = createServer((request, response) => {
    remotes.push((request.socket.remoteAddress ?? "").replace(/^::ffff:/, ""));
    response.writeHead(200, { "content-type": "text/plain", connection: "close" });
    response.end(marker);
  });
  return new Promise((resolveProbe, reject) => {
    server.once("error", reject);
    server.listen({ host: address, port, exclusive: true }, () => {
      server.off("error", reject);
      resolveProbe({
        marker,
        remotes,
        close: () =>
          new Promise<void>((resolveClose) => {
            server.closeAllConnections();
            server.close(() => resolveClose());
          }),
      });
    });
  });
}

export interface PeerAfterStopEvidence {
  /** Outcome of a TCP connect from this Mac to the share's address and port right after Stop. */
  onThisMac: string;
  /** Whether the probe could bind the share's exact address and port after Stop. */
  probeBound: boolean;
  /** The probe's per-run marker ("" when it did not bind). */
  probeMarker: string;
  /** Body the peer received from the share's URL while the probe held the port. */
  peerBodyWhileProbing: string;
  /** Remote addresses the probe saw. */
  probeRemotes: readonly string[];
  /** The peer's address as the engine's client list named it before Stop. */
  peerAddress: string;
  /** curl exit code from the peer to the share's URL after the probe closed. */
  peerExitAfterProbeClosed: number;
  /** curl exit code from the peer to a never-used port on the same address (also closed on this Mac). */
  peerBaselineExit: number;
  /**
   * Accept only a refusal (curl exit 7) after the probe closed, never a timeout. Used where the
   * path carries resets, e.g. a VM peer on its own virtual bridge (verifier report wf-r534-g1).
   */
  requireRefusal?: boolean;
}

/**
 * Decides whether the peer's view after Stop sharing shows the share gone. A timeout that equals a
 * closed-port baseline is not enough on its own: the probe must also show the peer reaching the
 * exact address and port and getting the probe's answer instead of the engine's.
 */
export function assessPeerAfterStop(evidence: PeerAfterStopEvidence): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (evidence.onThisMac !== "refused") reasons.push(`on this Mac the port was ${evidence.onThisMac}, not refused`);
  if (!evidence.probeBound) reasons.push("the probe could not bind the share's address and port");
  if (!evidence.probeMarker || evidence.peerBodyWhileProbing.trim() !== evidence.probeMarker) {
    reasons.push("the peer's request to the share's URL was not answered by the probe");
  }
  if (!evidence.peerAddress || !evidence.probeRemotes.includes(evidence.peerAddress)) {
    reasons.push(`the probe did not see the peer's address ${evidence.peerAddress || "(none)"}`);
  }
  const refused = evidence.peerExitAfterProbeClosed === 7;
  const timedOutLikeClosedPort = evidence.peerExitAfterProbeClosed === 28 && evidence.peerBaselineExit === 28;
  if (evidence.requireRefusal && !refused) {
    reasons.push(`after the probe closed the peer got curl exit ${evidence.peerExitAfterProbeClosed}; a refusal (7) is required`);
  } else if (!refused && !timedOutLikeClosedPort) {
    reasons.push(
      `after the probe closed the peer got curl exit ${evidence.peerExitAfterProbeClosed} (baseline ${evidence.peerBaselineExit}); ` +
        "expected 7, or 28 matching a closed-port baseline of 28",
    );
  }
  return { ok: reasons.length === 0, reasons };
}
