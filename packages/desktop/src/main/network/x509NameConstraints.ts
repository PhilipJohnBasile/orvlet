// RFC 5280 NameConstraints (OID 2.5.29.30) evaluation for dNSName and iPAddress
// subtrees (specs/network-proxy.md, row 3309).

import { isIP } from "node:net";
import { distinguishedNamesEqual } from "./x509Asn1.js";
import type { ParsedGeneralName, ParsedX509Details } from "./x509DerReader.js";

function normalizeDnsLabelText(value: string): string | null {
  const normalized = value.toLowerCase().replace(/\.$/, "");
  const domain = normalized.startsWith(".") ? normalized.slice(1) : normalized;
  if (!domain) return null;
  for (const label of domain.split(".")) {
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) return null;
  }
  return normalized;
}

function parseIpv4Bytes(ip: string): Uint8Array | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i += 1) {
    const part = parts[i]!;
    if (!/^\d{1,3}$/.test(part) || (part.length > 1 && part.startsWith("0"))) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    out[i] = value;
  }
  return out;
}

function parseIpv6Bytes(ip: string): Uint8Array | null {
  const lower = ip.toLowerCase();
  const doubleColonParts = lower.split("::");
  if (doubleColonParts.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4Bytes(token);
        if (!v4) return null;
        groups.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };
  const left = parseSide(doubleColonParts[0]!);
  const right = doubleColonParts.length === 2 ? parseSide(doubleColonParts[1]!) : [];
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (doubleColonParts.length === 1 ? missing !== 0 : missing < 1) return null;
  const zeros = Array.from({ length: missing }, () => 0);
  const groups = [...left, ...zeros, ...right];
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    out[i * 2] = (groups[i]! >> 8) & 0xff;
    out[i * 2 + 1] = groups[i]! & 0xff;
  }
  return out;
}

function parseIpBytes(ip: string): Uint8Array | null {
  const kind = isIP(ip);
  if (kind === 4) return parseIpv4Bytes(ip);
  if (kind === 6) return parseIpv6Bytes(ip);
  return null;
}

function matchesDnsConstraint(name: string, constraint: string): boolean {
  const value = normalizeDnsLabelText(name);
  const allowed = normalizeDnsLabelText(constraint);
  if (!value || value.startsWith(".") || !allowed) return false;
  return allowed.startsWith(".")
    ? value.endsWith(allowed)
    : value === allowed || value.endsWith(`.${allowed}`);
}

function isContiguousCidrMask(mask: Uint8Array): boolean {
  let sawZeroBit = false;
  for (let i = 0; i < mask.length; i += 1) {
    const byte = mask[i]!;
    if (sawZeroBit) {
      if (byte !== 0) return false;
      continue;
    }
    if (byte === 0xff) continue;
    // A partial byte in a contiguous CIDR prefix has all leading 1s then 0s:
    // inverted (~byte & 0xff) is of the form (2^k - 1), so inv & (inv + 1) === 0.
    const inv = ~byte & 0xff;
    if ((inv & (inv + 1)) !== 0) return false;
    sawZeroBit = true;
  }
  return true;
}

function matchesIpConstraint(address: Uint8Array, range: Uint8Array): boolean {
  if ((address.length !== 4 && address.length !== 16) || range.length !== address.length * 2) {
    return false;
  }
  const mask = range.subarray(address.length);
  if (!isContiguousCidrMask(mask)) return false;
  for (let i = 0; i < address.length; i += 1) {
    if ((address[i]! & mask[i]!) !== (range[i]! & mask[i]!)) return false;
  }
  return true;
}

function matchesGeneralNameConstraint(
  name: ParsedGeneralName,
  constraint: ParsedGeneralName,
): boolean {
  if (name.type !== constraint.type) return false;
  if (name.type === 2 && constraint.type === 2 && "value" in name && "value" in constraint) {
    return matchesDnsConstraint(name.value, constraint.value);
  }
  if (name.type === 7 && constraint.type === 7 && "bytes" in name && "bytes" in constraint) {
    return matchesIpConstraint(name.bytes, constraint.bytes);
  }
  return false;
}

function isSupportedConstraintSubtree(base: ParsedGeneralName): boolean {
  if (base.type === 2 && "value" in base) return normalizeDnsLabelText(base.value) !== null;
  if (base.type === 7 && "bytes" in base) {
    if (base.bytes.length !== 8 && base.bytes.length !== 32) return false;
    return isContiguousCidrMask(base.bytes.subarray(base.bytes.length / 2));
  }
  return false;
}

function checkNameAgainstConstraintSets(
  name: ParsedGeneralName,
  permitted: readonly ParsedGeneralName[],
  excluded: readonly ParsedGeneralName[],
): boolean {
  if (excluded.some((subtree) => matchesGeneralNameConstraint(name, subtree))) return false;
  const permittedOfType = permitted.filter((subtree) => subtree.type === name.type);
  if (
    permittedOfType.length > 0 &&
    !permittedOfType.some((subtree) => matchesGeneralNameConstraint(name, subtree))
  ) {
    return false;
  }
  return true;
}

/**
 * Enforce every CA's NameConstraints independently against all subordinate
 * certificates and the requested hostname (OR within one CA level, AND across
 * parent/child CA levels so a child CA can never widen its parent's limits).
 */
export function verifyPathNameConstraints(
  path: readonly { details: ParsedX509Details }[],
  hostname: string,
): boolean {
  const hostIpBytes = parseIpBytes(hostname);
  const hostGeneralName: ParsedGeneralName = hostIpBytes
    ? { type: 7, bytes: hostIpBytes }
    : { type: 2, value: hostname };

  for (let issuerIndex = 1; issuerIndex < path.length; issuerIndex += 1) {
    const constraints = path[issuerIndex]!.details.nameConstraints;
    if (!constraints) continue;
    const { permitted, excluded } = constraints;
    if (permitted.length + excluded.length === 0) return false;
    for (const subtree of [...permitted, ...excluded]) {
      if (!isSupportedConstraintSubtree(subtree)) return false;
    }
    if (!checkNameAgainstConstraintSets(hostGeneralName, permitted, excluded)) return false;

    for (let subjectIndex = 0; subjectIndex < issuerIndex; subjectIndex += 1) {
      const subject = path[subjectIndex]!;
      if (
        subjectIndex > 0 &&
        distinguishedNamesEqual(subject.details.subject, subject.details.issuer)
      ) {
        continue;
      }
      const names = subject.details.subjectAltNames;
      if (subjectIndex === 0) {
        const expectedType = hostIpBytes ? 7 : 2;
        if (!names || !names.some((entry) => entry.type === expectedType)) return false;
        for (const entry of names) {
          if (entry.type === 2 && "value" in entry) {
            const normalized = normalizeDnsLabelText(entry.value);
            if (!normalized || normalized.startsWith(".")) return false;
          }
        }
      }
      for (const name of names ?? []) {
        if (!checkNameAgainstConstraintSets(name, permitted, excluded)) return false;
      }
    }
  }
  return true;
}
