// SPDX-License-Identifier: Apache-2.0
// Terminal PTY reply control-character injection sanitizer (iTerm2 v3.7.9) and per-host
// SSH OSC 52 clipboard consent policy (cmux Dec 2026; specs/dec-2026-audit-council-upgrades.md).

export {
  sanitizeTerminalPtyReply,
  type SanitizedPtyReply,
  type TerminalPtyReplyKind,
} from "@orvlet/shared/terminal-insertion";

export type Osc52ConsentDecision = "allow" | "deny" | "prompt";

export interface Osc52ConsentRequest {
  readonly hostId: string;
  readonly isRemoteSsh: boolean;
  readonly byteLength: number;
}

export interface Osc52ConsentVerdict {
  readonly decision: Osc52ConsentDecision;
  readonly hostKey: string;
  readonly reason: string;
}

const OSC52_MAX_BYTES = 256 * 1024;

export function normalizeOsc52HostKey(hostId: string): string {
  return hostId.trim().toLowerCase();
}

/**
 * Per-host remembered consent store for remote SSH OSC 52 clipboard writes.
 * Local PTY writes remain permitted within byte bounds; remote SSH hosts default to `prompt`
 * until the user explicitly chooses `allow` or `deny` for that host.
 */
export class Osc52HostConsentStore {
  private readonly policies = new Map<string, "allow" | "deny">();

  constructor(initial?: Readonly<Record<string, "allow" | "deny">>) {
    if (initial) {
      for (const [host, decision] of Object.entries(initial)) {
        const key = normalizeOsc52HostKey(host);
        if (key) this.policies.set(key, decision);
      }
    }
  }

  setHostDecision(hostId: string, decision: "allow" | "deny"): void {
    const key = normalizeOsc52HostKey(hostId);
    if (!key) throw new Error("A non-empty host identifier is required for OSC 52 consent.");
    this.policies.set(key, decision);
  }

  clearHostDecision(hostId: string): boolean {
    return this.policies.delete(normalizeOsc52HostKey(hostId));
  }

  snapshot(): Record<string, "allow" | "deny"> {
    return Object.fromEntries([...this.policies.entries()].sort(([a], [b]) => a.localeCompare(b)));
  }

  evaluate(request: Osc52ConsentRequest): Osc52ConsentVerdict {
    const hostKey = normalizeOsc52HostKey(request.hostId) || "local";
    if (!Number.isFinite(request.byteLength) || request.byteLength < 0 || request.byteLength > OSC52_MAX_BYTES) {
      return {
        decision: "deny",
        hostKey,
        reason: `OSC 52 clipboard payload exceeds the ${OSC52_MAX_BYTES} byte safety bound.`,
      };
    }
    if (!request.isRemoteSsh) {
      return { decision: "allow", hostKey, reason: "Local terminal OSC 52 clipboard write allowed." };
    }
    const remembered = this.policies.get(hostKey);
    if (remembered === "allow") {
      return { decision: "allow", hostKey, reason: `Remembered allow policy for SSH host ${hostKey}.` };
    }
    if (remembered === "deny") {
      return { decision: "deny", hostKey, reason: `Remembered deny policy for SSH host ${hostKey}.` };
    }
    return {
      decision: "prompt",
      hostKey,
      reason: `Remote SSH host ${hostKey} requested clipboard access via OSC 52; user consent required.`,
    };
  }
}
