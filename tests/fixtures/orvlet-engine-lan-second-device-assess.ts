// specs/orvlet-engine-lan-sharing.md, "Network peer and second-device check (ledger row 534)",
// "Result and exit status". The decision of the owner-present second-device check, kept pure so it
// is unit-tested without an engine or a model (tests/orvlet-engine-lan-second-device-assess.test.ts).
//
// Verifier report wf-r534-g1: the check used to pass on any two accepted requests from another
// address (no chat completion needed) and returned PASS, exit 0, for a peer off the serving subnet
// (a VM on this Mac). Now a peer qualifies only through the engine's own request log, with a 200
// models answer AND a 200 chat completion, and PASS needs a same-subnet peer on a Wi-Fi/Ethernet
// interface plus the after-Stop probe seeing that peer.
import { orvletEngineLogEntrySchema } from "../../packages/shared/src/orvlet-engine-monitor.ts";

/** One `lan.request` entry of the engine log: a request the share served (refusals are `lan.refused`). */
export interface LanRequestEntry {
  client: string;
  method: string;
  route: string;
  status: number;
}

/** The `lan.request` entries of engine log text (JSON lines); other events and invalid lines are skipped. */
export function parseLanRequestEntries(text: string): LanRequestEntry[] {
  const entries: LanRequestEntry[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const parsed = orvletEngineLogEntrySchema.safeParse(value);
    if (!parsed.success || parsed.data.event !== "lan.request") continue;
    const { client, method, route, status } = parsed.data.fields;
    if (typeof client !== "string" || typeof method !== "string" || typeof route !== "string" || typeof status !== "number") continue;
    entries.push({ client, method, route, status });
  }
  return entries;
}

export interface PeerRequests {
  address: string;
  /** `GET /v1/models` answered 200. */
  models: number;
  /** `POST /v1/chat/completions` answered 200. */
  chat: number;
  /** Every served request from this address (any route and status). */
  served: number;
}

/** Served requests per address that is not this Mac's, in first-seen order. */
export function peerRequests(entries: readonly LanRequestEntry[], ownAddresses: ReadonlySet<string>): PeerRequests[] {
  const peers = new Map<string, PeerRequests>();
  for (const entry of entries) {
    if (ownAddresses.has(entry.client)) continue;
    const peer = peers.get(entry.client) ?? { address: entry.client, models: 0, chat: 0, served: 0 };
    peer.served += 1;
    if (entry.status === 200 && entry.method === "GET" && entry.route === "/v1/models") peer.models += 1;
    if (entry.status === 200 && entry.method === "POST" && entry.route === "/v1/chat/completions") peer.chat += 1;
    peers.set(entry.client, peer);
  }
  return [...peers.values()];
}

/** A peer that asked for the model list and got one chat completion, both answered 200. */
export function qualifies(peer: PeerRequests): boolean {
  return peer.models > 0 && peer.chat > 0;
}

function toNumber(address: string): number {
  return address.split(".").reduce((value, part) => value * 256 + Number(part), 0);
}

/** Whether `peer` is in the subnet of `serving` under `netmask` (all dotted IPv4). */
export function sameSubnet(peer: string, serving: string, netmask: string): boolean {
  const mask = toNumber(netmask);
  return ((toNumber(peer) & mask) >>> 0) === ((toNumber(serving) & mask) >>> 0);
}

/** Wi-Fi and Ethernet interfaces on macOS are `en<N>`; bridges, tunnels and VM interfaces are not. */
export function isWifiOrEthernetInterface(name: string | null): boolean {
  return name !== null && /^en\d+$/u.test(name);
}

export type SecondDeviceResult = "PASS" | "PASS_NOT_SAME_LAN" | "INCOMPLETE" | "NO_PEER" | "FAIL_AFTER_STOP" | "INTERRUPTED";

export const SECOND_DEVICE_EXIT: Record<SecondDeviceResult, number> = {
  PASS: 0,
  INCOMPLETE: 1,
  NO_PEER: 1,
  FAIL_AFTER_STOP: 1,
  PASS_NOT_SAME_LAN: 3,
  INTERRUPTED: 130,
};

export interface SecondDeviceEvidence {
  servingAddress: string;
  /** The interface that holds the serving address, or null when it was not found. */
  servingInterface: { name: string; netmask: string } | null;
  /** Every `lan.request` entry of the engine log for this run. */
  entries: readonly LanRequestEntry[];
  ownAddresses: ReadonlySet<string>;
  interrupted: boolean;
  /** Whether the engine still reported sharing on after Stop. */
  stoppedEnabled: boolean;
  /** Whether a connection from this Mac to the serving address and port still succeeded after Stop. */
  listeningAfterStop: boolean;
  /** Whether the after-Stop probe could bind the share's address and port. */
  probeBound: boolean;
  /** Remote addresses the after-Stop probe saw. */
  probeRemotes: readonly string[];
}

export interface SecondDeviceAssessment {
  result: SecondDeviceResult;
  exitCode: number;
  /** The qualifying peer the decision is about, if any. */
  peer: (PeerRequests & { onServingSubnet: boolean | null }) | null;
  peers: Array<PeerRequests & { qualifies: boolean; onServingSubnet: boolean | null }>;
  servingInterfaceIsWifiOrEthernet: boolean;
  afterStopProbeSawPeer: boolean;
  reasons: string[];
}

export function assessSecondDevice(evidence: SecondDeviceEvidence): SecondDeviceAssessment {
  const reasons: string[] = [];
  const subnetOf = (address: string): boolean | null =>
    evidence.servingInterface ? sameSubnet(address, evidence.servingAddress, evidence.servingInterface.netmask) : null;
  const peers = peerRequests(evidence.entries, evidence.ownAddresses).map((peer) => ({
    ...peer,
    qualifies: qualifies(peer),
    onServingSubnet: subnetOf(peer.address),
  }));
  const qualifying = peers.filter((peer) => peer.qualifies);
  // Prefer a same-subnet peer when several qualified.
  const chosen = qualifying.find((peer) => peer.onServingSubnet === true) ?? qualifying[0] ?? null;
  const peer = chosen
    ? { address: chosen.address, models: chosen.models, chat: chosen.chat, served: chosen.served, onServingSubnet: chosen.onServingSubnet }
    : null;
  const wired = isWifiOrEthernetInterface(evidence.servingInterface?.name ?? null);
  const sawPeer = peer !== null && evidence.probeBound && evidence.probeRemotes.includes(peer.address);
  const done = (result: SecondDeviceResult): SecondDeviceAssessment => ({
    result,
    exitCode: SECOND_DEVICE_EXIT[result],
    peer,
    peers,
    servingInterfaceIsWifiOrEthernet: wired,
    afterStopProbeSawPeer: sawPeer,
    reasons,
  });

  if (!peer) {
    for (const other of peers) {
      reasons.push(
        `${other.address}: ${other.models} models answered 200, ${other.chat} chat completions answered 200 ` +
          `(${other.served} served); both a models list and a chat completion are needed`,
      );
    }
    if (peers.length === 0) reasons.push("no address other than this Mac's had a request served");
    if (evidence.interrupted) return done("INTERRUPTED");
    return done(peers.length > 0 ? "INCOMPLETE" : "NO_PEER");
  }

  if (evidence.stoppedEnabled) reasons.push("the engine still reported sharing on after Stop");
  if (evidence.listeningAfterStop) reasons.push(`something still accepted connections on ${evidence.servingAddress} after Stop`);
  if (!evidence.probeBound) reasons.push("the after-Stop probe could not bind the share's address and port");
  else if (!sawPeer) {
    reasons.push(`the after-Stop probe did not see ${peer.address} (saw ${evidence.probeRemotes.join(", ") || "nothing"})`);
  }
  const afterStopOk = !evidence.stoppedEnabled && !evidence.listeningAfterStop && sawPeer;

  let sameLan = true;
  if (peer.onServingSubnet !== true) {
    sameLan = false;
    reasons.push(
      peer.onServingSubnet === false
        ? `${peer.address} is not on ${evidence.servingAddress}'s subnet (a VM on this Mac, or a routed/VPN peer)`
        : `the interface of ${evidence.servingAddress} was not found, so the peer's subnet is unknown`,
    );
  }
  if (!wired) {
    sameLan = false;
    reasons.push(
      `${evidence.servingAddress} is on ${evidence.servingInterface?.name ?? "an unknown interface"}, ` +
        "not a Wi-Fi or Ethernet interface (en<N>): a virtual bridge, VPN or tunnel is not the LAN",
    );
  }

  if (evidence.interrupted && !afterStopOk) return done("INTERRUPTED");
  if (!afterStopOk) return done("FAIL_AFTER_STOP");
  return done(sameLan ? "PASS" : "PASS_NOT_SAME_LAN");
}
