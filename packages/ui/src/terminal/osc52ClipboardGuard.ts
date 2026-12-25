// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Per-host SSH OSC 52 clipboard consent guard for xterm ClipboardAddon
// (specs/dec-2026-audit-council-upgrades.md, ledger row #3453).
import type { ClipboardSelectionType, IClipboardProvider } from "@xterm/addon-clipboard";
import { isRemoteTerminalCommand } from "./predictiveEcho.js";

export const OSC52_MAX_CLIPBOARD_BYTES = 256 * 1024;

export interface TerminalOsc52Target {
  readonly isRemoteSsh: boolean;
  readonly hostId: string;
}

export interface Osc52ConsentDecisionResult {
  readonly decision: "allow" | "deny" | "prompt";
  readonly hostKey: string;
  readonly reason: string;
}

export interface PendingOsc52ClipboardRequest {
  readonly id: number;
  readonly hostId: string;
  readonly byteLength: number;
  readonly selection: ClipboardSelectionType;
  readonly text: string;
}

const SSH_FLAGS_WITH_VALUE = new Set([
  "-B", "-b", "-c", "-D", "-E", "-e", "-F", "-I", "-i", "-J", "-L",
  "-l", "-m", "-O", "-o", "-P", "-p", "-Q", "-R", "-S", "-W", "-w",
  "-M",
]);

function normalizeHostToken(raw: string): string | null {
  const trimmed = raw.trim().replace(/^['"]|['"]$/gu, "");
  if (!trimmed) return null;
  const withoutProtocol = trimmed.replace(/^ssh:\/\//iu, "");
  const atIndex = withoutProtocol.lastIndexOf("@");
  const hostPort = (atIndex >= 0 ? withoutProtocol.slice(atIndex + 1) : withoutProtocol).split("/")[0] ?? "";
  if (!hostPort) return null;
  // Handle IPv6 brackets like [::1]:22 or host:22.
  const host = hostPort.startsWith("[")
    ? (hostPort.match(/^\[([^\]]+)\]/u)?.[1] ?? hostPort)
    : hostPort.replace(/:\d+$/u, "");
  const normalized = host.trim().toLowerCase();
  return normalized.length > 0 && !normalized.startsWith("-") ? normalized : null;
}

/** Extracts canonical SSH host from a remote workspace identity (e.g. `remote:ssh:host:22:user:/path`). */
export function parseRemoteSshHostFromWorkspaceIdentity(workspaceIdentity?: string): string | null {
  const trimmed = workspaceIdentity?.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase().startsWith("remote:ssh:")) {
    const rest = trimmed.slice("remote:ssh:".length);
    const firstColon = rest.indexOf(":");
    const hostSegment = firstColon >= 0 ? rest.slice(0, firstColon) : rest;
    return normalizeHostToken(hostSegment);
  }
  if (trimmed.toLowerCase().startsWith("ssh://")) {
    return normalizeHostToken(trimmed);
  }
  return null;
}

/** Extracts the target host from an active `ssh`, `mosh`, `autossh`, or `sshpass` command line. */
export function parseRemoteSshHostFromCommand(command: string): string | null {
  if (!isRemoteTerminalCommand(command)) return null;
  const words = command.trim().split(/\s+/u).filter(Boolean);
  let i = 0;
  if (words[i] === "sudo") {
    i += 1;
    while (i < words.length && words[i]?.startsWith("-")) i += 1;
  }
  const binary = (words[i] ?? "").split("/").pop()?.toLowerCase() ?? "";
  i += 1;
  if (binary === "sshpass") {
    while (i < words.length && words[i]?.startsWith("-")) {
      const flag = words[i]!;
      i += flag === "-p" || flag === "-f" || flag === "-d" ? 2 : 1;
    }
    if (i < words.length && ((words[i] ?? "").split("/").pop()?.toLowerCase() ?? "") === "ssh") {
      i += 1;
    }
  }
  while (i < words.length) {
    const token = words[i]!;
    if (token === "--") {
      i += 1;
      break;
    }
    if (token.startsWith("-")) {
      i += SSH_FLAGS_WITH_VALUE.has(token) ? 2 : 1;
      continue;
    }
    return normalizeHostToken(token);
  }
  return i < words.length ? normalizeHostToken(words[i]!) : null;
}

/** Resolves whether an OSC 52 event originates from a local shell or a remote SSH host. */
export function resolveTerminalOsc52Target(input: {
  readonly workspaceIdentity?: string;
  readonly remoteForeground: boolean;
  readonly runningCommands: readonly string[];
}): TerminalOsc52Target {
  const fromIdentity = parseRemoteSshHostFromWorkspaceIdentity(input.workspaceIdentity);
  if (fromIdentity) {
    return { isRemoteSsh: true, hostId: fromIdentity };
  }
  for (const command of input.runningCommands) {
    const fromCommand = parseRemoteSshHostFromCommand(command);
    if (fromCommand) {
      return { isRemoteSsh: true, hostId: fromCommand };
    }
  }
  if (input.remoteForeground || input.runningCommands.some((command) => isRemoteTerminalCommand(command))) {
    return { isRemoteSsh: true, hostId: "ssh-remote" };
  }
  return { isRemoteSsh: false, hostId: "local" };
}

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export interface CreateOsc52ClipboardProviderOptions {
  getTarget(): TerminalOsc52Target;
  evaluateConsent?: (request: {
    hostId: string;
    isRemoteSsh: boolean;
    byteLength: number;
  }) => Promise<Osc52ConsentDecisionResult>;
  writeSystemClipboard(text: string): Promise<void>;
  readSystemClipboard(): Promise<string>;
  onPromptRequired(request: PendingOsc52ClipboardRequest): void;
  onBlocked?: (details: { hostId: string; reason: string; operation: "read" | "write" }) => void;
}

/**
 * Wraps browser clipboard access for `@xterm/addon-clipboard` so remote SSH OSC 52 clipboard
 * writes require explicit per-host consent (and respect the 256 KiB payload safety bound),
 * and remote queries always receive an empty payload.
 */
export function createOsc52ClipboardProvider(
  options: CreateOsc52ClipboardProviderOptions,
): IClipboardProvider {
  let nextRequestId = 0;

  async function evaluate(
    target: TerminalOsc52Target,
    byteLength: number,
  ): Promise<Osc52ConsentDecisionResult> {
    if (!Number.isFinite(byteLength) || byteLength < 0 || byteLength > OSC52_MAX_CLIPBOARD_BYTES) {
      return {
        decision: "deny",
        hostKey: target.hostId,
        reason: `OSC 52 clipboard payload exceeds the ${OSC52_MAX_CLIPBOARD_BYTES} byte safety bound.`,
      };
    }
    if (options.evaluateConsent) {
      try {
        return await options.evaluateConsent({
          hostId: target.hostId,
          isRemoteSsh: target.isRemoteSsh,
          byteLength,
        });
      } catch {
        // Fail closed on IPC error for remote SSH sessions.
        if (target.isRemoteSsh) {
          return {
            decision: "prompt",
            hostKey: target.hostId,
            reason: `Remote SSH host ${target.hostId} requested clipboard access via OSC 52; user consent required.`,
          };
        }
      }
    }
    if (!target.isRemoteSsh) {
      return {
        decision: "allow",
        hostKey: target.hostId,
        reason: "Local terminal OSC 52 clipboard write allowed.",
      };
    }
    return {
      decision: "prompt",
      hostKey: target.hostId,
      reason: `Remote SSH host ${target.hostId} requested clipboard access via OSC 52; user consent required.`,
    };
  }

  return {
    async readText(selection: ClipboardSelectionType): Promise<string> {
      if (selection !== "c") return "";
      const target = options.getTarget();
      if (target.isRemoteSsh) {
        options.onBlocked?.({
          hostId: target.hostId,
          reason: "SSH clipboard consent applies only to writes.",
          operation: "read",
        });
        return "";
      }
      return await options.readSystemClipboard();
    },

    async writeText(selection: ClipboardSelectionType, text: string): Promise<void> {
      if (selection !== "c") return;
      const target = options.getTarget();
      const byteLength = utf8ByteLength(text);
      const verdict = await evaluate(target, byteLength);
      if (verdict.decision === "allow") {
        await options.writeSystemClipboard(text);
        return;
      }
      if (verdict.decision === "deny") {
        options.onBlocked?.({
          hostId: verdict.hostKey,
          reason: verdict.reason,
          operation: "write",
        });
        return;
      }
      nextRequestId += 1;
      options.onPromptRequired({
        id: nextRequestId,
        hostId: verdict.hostKey,
        byteLength,
        selection,
        text,
      });
    },
  };
}
