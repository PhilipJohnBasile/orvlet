// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// OSC 7577 program-resume handler and safe handoff target builder for desktop xterm panes
// (row #3401, specs/council-cpu-cli-proof-and-owner-preflight.md).
import type { IDisposable, IParser } from "@xterm/xterm";
import {
  OSC7577_CODE,
  parseOsc7577Resume,
  type Osc7577ResumePayload,
} from "@orvlet/shared/cli-and-ops/terminal-osc7577-and-notices";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared/remote-workspace-identity";

const ESC = "\u001b";

export interface Osc7577ResumeHandoffTarget {
  readonly sessionId: string;
  readonly profile: string;
  readonly toolRestrictions: readonly string[];
  readonly cwd?: string;
  readonly tokenPresent: boolean;
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
}

/**
 * Parses the data body delivered by xterm's `registerOscHandler(7577, ...)` using the shared
 * fail-closed `parseOsc7577Resume` codec. Rejects control characters, raw tokens, and invalid fields.
 */
export function parseTerminalOsc7577Data(data: string): Osc7577ResumePayload | null {
  if (typeof data !== "string" || data.length === 0 || data.length > 4000) {
    return null;
  }
  return parseOsc7577Resume(`${ESC}]${OSC7577_CODE};${data}${ESC}\\`);
}

/**
 * Registers xterm's `OSC 7577` handler. Always returns `true` so neither valid resume frames
 * nor rejected/secret-bearing payloads paint into the visible terminal buffer.
 */
export function registerTerminalOsc7577Handler(
  parser: IParser,
  onResume: (payload: Osc7577ResumePayload) => void,
  onMalformed?: () => void,
): IDisposable {
  return parser.registerOscHandler(OSC7577_CODE, (data) => {
    const parsed = parseTerminalOsc7577Data(data);
    if (parsed) {
      onResume(parsed);
    } else {
      onMalformed?.();
    }
    return true;
  });
}

/**
 * Builds a structured, non-executable desktop session resume handoff target from validated
 * `OSC 7577` coordinates. Preserves remote workspace identity without merging by local path.
 */
export function buildOsc7577ResumeHandoffTarget(
  payload: Osc7577ResumePayload,
  context: { workspaceKey?: string; cwd?: string },
): Osc7577ResumeHandoffTarget {
  const key = context.workspaceKey?.trim() || "";
  const isRemote = key.length > 0 && isRemoteWorkspaceIdentity(key);
  const workspacePath = isRemote
    ? (context.cwd?.trim() || payload.cwd?.trim() || key)
    : (payload.cwd?.trim() || context.cwd?.trim() || key);

  return {
    sessionId: payload.sessionId,
    profile: payload.profile,
    toolRestrictions: payload.toolRestrictions,
    ...(payload.cwd !== undefined ? { cwd: payload.cwd } : {}),
    tokenPresent: payload.tokenPresent,
    workspacePath,
    ...(isRemote ? { workspaceIdentity: key } : {}),
  };
}
