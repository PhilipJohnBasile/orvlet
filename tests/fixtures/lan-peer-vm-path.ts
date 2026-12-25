// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// How a VM peer reaches a LAN share on this Mac (specs/orvlet-engine-lan-sharing.md, "Verification",
// ledger row 476). Pure functions over what the VM's own network stack reports (`/proc/net/route` and
// its interface addresses) and this Mac's addresses, so the opt-in VM acceptance test can tell, before
// it shares anything, whether the VM's packets will reach the share without a relay on this Mac, and
// which host route (in the VM only) makes them do so.

/** One row of Linux's `/proc/net/route`. Addresses are dotted IPv4 strings. */
export interface PeerRoute {
  iface: string;
  destination: string;
  gateway: string;
  mask: string;
  metric: number;
}

/** One IPv4 address of the VM, as Node's `os.networkInterfaces()` reports it in the VM. */
export interface PeerInterfaceAddress {
  iface: string;
  address: string;
  netmask: string;
}

/**
 * How the VM's packets to the share address travel.
 *
 * - `direct`: the share address is on a link the VM is attached to; the packets arrive on this Mac's
 *   interface that owns the share address.
 * - `routed`: the VM sends them to one of this Mac's addresses on a link it is attached to, and this
 *   Mac delivers them locally. They arrive on that link's interface (for example `bridge100`), not on
 *   the interface that owns the share address (for example `en0`).
 * - `needs-route`: the VM's current route goes through a gateway that is not this Mac (colima's
 *   user-mode NAT, `192.168.5.2`), which relays the connection from this Mac itself; `add` is the
 *   host route, in the VM only, that sends the packets to this Mac directly instead.
 * - `unreachable`: no link of the VM holds one of this Mac's addresses.
 */
export type PeerPath =
  | { kind: "direct"; iface: string }
  | { kind: "routed"; iface: string; gateway: string }
  | { kind: "needs-route"; current: { iface: string; gateway: string }; add: { destination: string; via: string; iface: string } }
  | { kind: "unreachable"; reason: string };

/** The label every piece of evidence from this path carries: it is never a second device on the LAN. */
export const VM_PEER_LABEL = "VM on the same Mac";
export const VM_PEER_NOT_EVIDENCE_OF =
  "a second device on the owner's LAN (physical Wi-Fi/Ethernet, router, client isolation) or the packaged app's Local Network prompt";

function hexToIPv4(hex: string): string {
  if (!/^[0-9A-Fa-f]{8}$/u.test(hex)) throw new Error(`not a /proc/net/route address: ${hex}`);
  // /proc/net/route prints the address in host byte order; Linux on x86-64 and arm64 is little-endian.
  const bytes = [6, 4, 2, 0].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
  return bytes.join(".");
}

export function ipv4ToNumber(address: string): number {
  const parts = address.split(".");
  if (parts.length !== 4) throw new Error(`not an IPv4 address: ${address}`);
  return parts.reduce((value, part) => {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255 || part === "") throw new Error(`not an IPv4 address: ${address}`);
    return value * 256 + octet;
  }, 0);
}

function maskBits(mask: string): number {
  return ipv4ToNumber(mask).toString(2).replace(/0/gu, "").length;
}

function sameSubnet(a: string, b: string, mask: string): boolean {
  const m = ipv4ToNumber(mask);
  // Unsigned arithmetic: JavaScript bitwise operators are signed 32-bit.
  return ((ipv4ToNumber(a) & m) >>> 0) === ((ipv4ToNumber(b) & m) >>> 0);
}

/** Parses Linux's `/proc/net/route` (read inside a container on the VM's host network). */
export function parseProcNetRoute(text: string): PeerRoute[] {
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  const header = lines.shift()?.split(/\s+/u) ?? [];
  const column = (name: string) => {
    const index = header.indexOf(name);
    if (index < 0) throw new Error(`/proc/net/route has no ${name} column`);
    return index;
  };
  const [iface, destination, gateway, mask, metric, flags] = ["Iface", "Destination", "Gateway", "Mask", "Metric", "Flags"].map(column);
  return lines
    .map((line) => line.split(/\s+/u))
    // RTF_UP (0x1): only usable routes.
    .filter((fields) => (Number.parseInt(fields[flags!]!, 16) & 0x1) === 0x1)
    .map((fields) => ({
      iface: fields[iface!]!,
      destination: hexToIPv4(fields[destination!]!),
      gateway: hexToIPv4(fields[gateway!]!),
      mask: hexToIPv4(fields[mask!]!),
      metric: Number(fields[metric!]),
    }));
}

/** The route the VM uses for `address`: longest prefix first, then the lowest metric. */
export function selectRoute(routes: readonly PeerRoute[], address: string): PeerRoute | undefined {
  return routes
    .filter((route) => sameSubnet(address, route.destination, route.mask))
    .sort((a, b) => maskBits(b.mask) - maskBits(a.mask) || a.metric - b.metric)[0];
}

/** Classifies the VM's path to `shareAddress` (see `PeerPath`). */
export function classifyPeerPath(input: {
  routes: readonly PeerRoute[];
  peerAddresses: readonly PeerInterfaceAddress[];
  shareAddress: string;
  macAddresses: ReadonlySet<string>;
}): PeerPath {
  const { routes, peerAddresses, shareAddress, macAddresses } = input;
  if (!macAddresses.has(shareAddress)) return { kind: "unreachable", reason: `${shareAddress} is not one of this Mac's addresses` };
  const route = selectRoute(routes, shareAddress);
  const directLink = peerAddresses.find((entry) => sameSubnet(entry.address, shareAddress, entry.netmask));
  if (route && route.gateway === "0.0.0.0" && directLink && route.iface === directLink.iface) return { kind: "direct", iface: route.iface };
  if (route && route.gateway !== "0.0.0.0" && macAddresses.has(route.gateway)) return { kind: "routed", iface: route.iface, gateway: route.gateway };
  // A link of the VM on which one of this Mac's addresses sits: the Mac's side of the virtual bridge.
  const macOnLink = peerAddresses
    .map((entry) => ({ entry, mac: [...macAddresses].find((address) => sameSubnet(address, entry.address, entry.netmask)) }))
    .find((candidate) => candidate.mac !== undefined);
  if (!macOnLink?.mac) return { kind: "unreachable", reason: "no link of the VM holds one of this Mac's addresses (a NAT relay would make this Mac its own client)" };
  return {
    kind: "needs-route",
    current: { iface: route?.iface ?? "none", gateway: route?.gateway ?? "none" },
    add: { destination: `${shareAddress}/32`, via: macOnLink.mac, iface: macOnLink.entry.iface },
  };
}

/**
 * Whether an HTTPS share is expected to answer this path. The HTTPS listener is an `NWListener` whose
 * `requiredLocalEndpoint` is the share address, and Network.framework scopes such a listener to the
 * interface that owns the address (like `IP_BOUND_IF`): a connection whose packets arrive on another
 * interface of this Mac (the `routed` path, which arrives on the vmnet bridge) is never accepted and
 * the SYN goes unanswered. A device on the owner's LAN sends to the address over the interface that
 * owns it, which is the `direct` case. The HTTP listener is a plain BSD socket bound to the address
 * and answers both. Receipt row476 holds the probes that show this.
 */
export function httpsListenerAnswers(path: PeerPath): boolean {
  return path.kind === "direct";
}

/**
 * What a routed-path HTTPS check means. It explains the interface-scoped listener (this Mac connects,
 * the routed VM gets no answer); it is never evidence that HTTPS works from a physical device on the
 * interface that owns the address. Kept as one constant so the evidence cannot drift into a pass claim.
 */
export const ROUTED_HTTPS_MEANING =
  "explains the interface-scoped HTTPS listener (this Mac connects, a VM routed over another interface of this Mac gets no answer); not evidence that HTTPS works from a physical device on the network that owns the address, which remains unobserved";

export interface RoutedHttpsOutcome {
  fromThisMac: string;
  fromVm: { refused: boolean; outcome: string };
}

/** The evidence entry for a routed-path HTTPS check, always labelled as an explanation. */
export function routedHttpsEvidence(input: { baseUrl: string; port: number; observed: RoutedHttpsOutcome }): {
  scheme: "https";
  baseUrl: string;
  port: number;
  peer: typeof VM_PEER_LABEL;
  result: "explanation";
  meaning: typeof ROUTED_HTTPS_MEANING;
  routedInterfaceScoped: RoutedHttpsOutcome;
} {
  return {
    scheme: "https",
    baseUrl: input.baseUrl,
    port: input.port,
    peer: VM_PEER_LABEL,
    result: "explanation",
    meaning: ROUTED_HTTPS_MEANING,
    routedInterfaceScoped: input.observed,
  };
}
