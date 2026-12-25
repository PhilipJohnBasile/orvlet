/**
 * Whether a URL hostname names this machine or a host on the user's local network: loopback
 * (`localhost`, `*.localhost`, 127.0.0.0/8, ::1), RFC 1918 private IPv4 (10/8, 172.16/12, 192.168/16),
 * CGNAT/Tailscale (100.64/10), link-local (169.254/16, fe80::/10), IPv6 unique local (fc00::/7) and
 * mDNS `*.local` names. IPv4-mapped IPv6 addresses (`::ffff:127.0.0.1`, which URL parsing rewrites to
 * `::ffff:7f00:1`) are judged by their IPv4 address. Public names and addresses, including look-alikes such as `localhost.example.com`,
 * do not match.
 */
export function isLocalNetworkHost(hostname: string): boolean {
  let host = hostname.trim().toLowerCase();
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!host) return false;
  if (host.startsWith("[") && host.endsWith("]")) return isLocalIpv6(host.slice(1, -1));
  if (host.includes(":")) return isLocalIpv6(host);
  const ipv4 = parseIpv4(host);
  if (ipv4) return isLocalIpv4(ipv4);
  if (/^\d+(?:\.\d+)*$/.test(host)) return false;
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    (host.endsWith(".local") && host.length > ".local".length)
  );
}

function parseIpv4(host: string): readonly number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function isLocalIpv4([a, b]: readonly number[]): boolean {
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b! >= 64 && b! <= 127) ||
    (a === 169 && b === 254)
  );
}

function isLocalIpv6(address: string): boolean {
  const groups = parseIpv6(address.split("%")[0]!);
  if (!groups) return false;
  const leadingZero = (count: number) => groups.slice(0, count).every((group) => group === 0);
  // ::1 loopback.
  if (leadingZero(7) && groups[7] === 1) return true;
  // IPv4-mapped (::ffff:a.b.c.d, also written ::ffff:7f00:1 after URL parsing) and the deprecated
  // IPv4-compatible form (::a.b.c.d) carry an IPv4 address in the last 32 bits.
  if (leadingZero(5) && (groups[5] === 0xffff || groups[5] === 0) && !(groups[5] === 0 && groups[6] === 0)) {
    const high = groups[6]!;
    const low = groups[7]!;
    return isLocalIpv4([high >> 8, high & 0xff, low >> 8, low & 0xff]);
  }
  const first = groups[0]!;
  return (first & 0xffc0) === 0xfe80 || (first & 0xfe00) === 0xfc00;
}

/** Expands an IPv6 address (with optional `::` and dotted IPv4 tail) into eight 16-bit groups. */
function parseIpv6(host: string): readonly number[] | null {
  if (!/^[0-9a-f:.]+$/.test(host) || !host.includes(":")) return null;
  let text = host;
  const tail: number[] = [];
  const dotted = /:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (dotted) {
    const octets = parseIpv4(dotted[1]!);
    if (!octets) return null;
    tail.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
    text = text.slice(0, -dotted[1]!.length);
    if (text.endsWith(":") && !text.endsWith("::")) text = text.slice(0, -1);
  } else if (text.includes(".")) {
    return null;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (part === "") return [];
    const values: number[] = [];
    for (const group of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      values.push(Number.parseInt(group, 16));
    }
    return values;
  };
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  if (!head || !rest) return null;
  const explicit = head.length + rest.length + tail.length;
  if (halves.length === 1) return explicit === 8 ? [...head, ...tail] : null;
  if (explicit > 7) return null;
  return [...head, ...Array.from({ length: 8 - explicit }, () => 0), ...rest, ...tail];
}
