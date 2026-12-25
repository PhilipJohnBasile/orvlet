/**
 * Transitive peer pairing code broker (specs/peer-environments.md, "Transitive peer pairing brokering").
 *
 * A connected `full`-access peer link may ask this host to mint a 3-minute, single-use,
 * scope-attenuated pairing code (`requestedScopes ∩ callerScopes ∩ policyCeiling`).
 * Refused fail-closed when links are off, managed policy forbids, caller lacks `full` link access,
 * or the attenuated scope set is empty. Never logs codes or tokens.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import {
  attenuateTransitiveScopes,
  deviceScopes,
  TRANSITIVE_PAIRING_TTL_MS,
  type EnvironmentScope,
  type LinkAccessMode,
  type LinkState,
  type TransitivePairingBrokerRequest,
  type TransitivePairingBrokerResponse,
  type TransitivePairingDeniedCode,
} from "@orvlet/shared/peer-environments";
import { createPairingCode, normalizePairingCode } from "./remoteControlAuth.js";
import type { RemoteDeviceRecord } from "./remoteControlStore.js";

const MAX_BROKERED_CODES = 32;

interface BrokeredCodeEntry {
  codeHashHex: string;
  expiresAt: number;
  purpose: "peer-link" | "client";
  scopes: EnvironmentScope[];
  linkCeiling?: LinkAccessMode;
  brokeredByMachine: string;
  targetLabel?: string;
}

export type BrokerIssueResult =
  | { ok: true; response: TransitivePairingBrokerResponse }
  | { ok: false; deniedCode: TransitivePairingDeniedCode; message: string };

export type BrokerRedeemResult =
  | { matched: false }
  | { matched: true; ok: false; reason: "expired" }
  | {
      matched: true;
      ok: true;
      purpose: "peer-link" | "client";
      scopes: EnvironmentScope[];
      linkCeiling?: LinkAccessMode;
      brokeredByMachine: string;
      targetLabel?: string;
    };

function hashCodeHex(normalizedCode: string): string {
  return createHash("sha256").update(normalizedCode, "utf8").digest("hex");
}

function sameCodeHash(aHex: string, bHex: string): boolean {
  return timingSafeEqual(Buffer.from(aHex, "hex"), Buffer.from(bHex, "hex"));
}

/**
 * In-memory, single-use registry of brokered transitive pairing codes.
 * Independent from the interactive Settings pairing session; cleared when the listener stops.
 */
export class TransitivePairingBroker {
  private readonly entries = new Map<string, BrokeredCodeEntry>();

  constructor(private readonly pickCode: () => string = () => createPairingCode()) {}

  issue(input: {
    caller: RemoteDeviceRecord;
    callerLinkState: LinkState | null;
    linksEnabled: boolean;
    policyAllowed: boolean;
    policyScopeCeiling?: readonly EnvironmentScope[] | undefined;
    request: TransitivePairingBrokerRequest;
    now: number;
    fingerprint: string;
    addresses: Array<{ kind: "lan" | "tailscale"; host: string; port: number }>;
  }): BrokerIssueResult {
    if (!input.linksEnabled) {
      return {
        ok: false,
        deniedCode: "links-disabled",
        message: "Environment links are off on this machine.",
      };
    }
    if (!input.policyAllowed) {
      return {
        ok: false,
        deniedCode: "policy-forbidden",
        message: "Transitive pairing is not allowed by your administrator's policy.",
      };
    }
    if (!input.caller.link) {
      return {
        ok: false,
        deniedCode: "not-a-full-access-link",
        message: "Only a full-access linked environment may broker a pairing code.",
      };
    }
    if (input.callerLinkState !== "active") {
      return {
        ok: false,
        deniedCode: "link-expired",
        message: "This environment link is no longer active.",
      };
    }
    if (input.caller.link.access !== "full") {
      return {
        ok: false,
        deniedCode: "not-a-full-access-link",
        message: "Only a full-access link may broker a pairing code on this machine.",
      };
    }

    this.pruneExpired(input.now);
    if (this.entries.size >= MAX_BROKERED_CODES) {
      return {
        ok: false,
        deniedCode: "broker-full",
        message: "Too many brokered pairing codes are active. Wait for one to expire or be used.",
      };
    }

    const callerScopes = deviceScopes(input.caller.scopes);
    const attenuated = attenuateTransitiveScopes({
      purpose: input.request.purpose,
      requestedScopes: input.request.requestedScopes,
      requestedLinkAccess: input.request.linkAccess,
      callerScopes,
      callerLinkAccess: input.caller.link.access,
      policyCeiling: input.policyScopeCeiling,
    });
    if (attenuated.scopes.length === 0) {
      return {
        ok: false,
        deniedCode: "no-scopes",
        message: "No permitted scopes remain after applying caller and policy limits.",
      };
    }

    const code = this.pickCode();
    const codeHashHex = hashCodeHex(normalizePairingCode(code));
    const expiresAt = input.now + TRANSITIVE_PAIRING_TTL_MS;
    this.entries.set(codeHashHex, {
      codeHashHex,
      expiresAt,
      purpose: input.request.purpose,
      scopes: attenuated.scopes,
      ...(attenuated.linkCeiling ? { linkCeiling: attenuated.linkCeiling } : {}),
      brokeredByMachine: input.caller.link.machine,
      ...(input.request.targetLabel ? { targetLabel: input.request.targetLabel } : {}),
    });

    return {
      ok: true,
      response: {
        code,
        expiresAt,
        purpose: input.request.purpose,
        scopes: attenuated.scopes,
        ...(attenuated.linkCeiling ? { linkCeiling: attenuated.linkCeiling } : {}),
        fingerprint: input.fingerprint,
        addresses: input.addresses,
      },
    };
  }

  /**
   * Synchronously looks up and consumes a brokered pairing code (single-use).
   * Always deletes matching entries before returning so concurrent requests cannot race.
   */
  redeem(rawCode: string, now: number): BrokerRedeemResult {
    const normalized = normalizePairingCode(rawCode);
    if (!normalized) return { matched: false };
    const candidateHash = hashCodeHex(normalized);
    let found: BrokeredCodeEntry | null = null;
    for (const entry of this.entries.values()) {
      if (sameCodeHash(entry.codeHashHex, candidateHash)) {
        found = entry;
      }
    }
    if (!found) return { matched: false };
    // Synchronous spend before any async boundary.
    this.entries.delete(found.codeHashHex);
    if (found.expiresAt <= now) {
      return { matched: true, ok: false, reason: "expired" };
    }
    return {
      matched: true,
      ok: true,
      purpose: found.purpose,
      scopes: found.scopes,
      ...(found.linkCeiling ? { linkCeiling: found.linkCeiling } : {}),
      brokeredByMachine: found.brokeredByMachine,
      ...(found.targetLabel ? { targetLabel: found.targetLabel } : {}),
    };
  }

  pruneExpired(now: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  activeCount(now: number): number {
    this.pruneExpired(now);
    return this.entries.size;
  }
}
