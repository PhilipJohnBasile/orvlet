// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Recorded output of a workspace's ordinary terminals, kept on the Local Host's data folder so a new
// window or the next launch can show it above a fresh shell (specs/terminal-replay-modes.md). The
// text is redacted for secrets before it is written, bounded, and written with mode 0600. Nothing
// leaves the machine and nothing is recorded for coding-agent or handoff programs.
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { redactSecretText } from "@orvlet/shared";
import { redactHeaderlessKeyBodies } from "./headerlessKeyRedaction.js";

export const TERMINAL_REPLAY_MAX_TERMINALS = 8;
export const TERMINAL_REPLAY_MAX_CHARS = 64 * 1024;
export const TERMINAL_REPLAY_DEBOUNCE_MS = 4_000;

interface ReplayFile {
  version: 1;
  workspaceKey: string;
  savedAt: number;
  terminals: string[];
}

export function redactReplayText(raw: string): string {
  // Line ends are redacted as "\n" and written back as "\r\n", which a terminal needs to start a line at column 0.
  const lines = redactSecretText(raw.replace(/\r\n/gu, "\n")).split("\n");
  return redactHeaderlessKeyBodies(lines).join("\r\n").slice(-TERMINAL_REPLAY_MAX_CHARS);
}

export interface TerminalReplayStore {
  /** Recorded output of the workspace's terminals, oldest first (empty when none or unreadable). */
  load(workspaceKey: string): Promise<string[]>;
  /** Replaces the workspace's record with these terminals' output (redacted and bounded here). */
  save(workspaceKey: string, rawTerminals: readonly string[]): Promise<void>;
  clear(workspaceKey: string): Promise<void>;
}

export function createTerminalReplayStore(dir: string): TerminalReplayStore {
  const fileFor = (workspaceKey: string) => join(dir, `${createHash("sha256").update(workspaceKey).digest("hex").slice(0, 32)}.json`);
  return {
    async load(workspaceKey) {
      try {
        const parsed = JSON.parse(await readFile(fileFor(workspaceKey), "utf8")) as Partial<ReplayFile>;
        if (parsed.version !== 1 || parsed.workspaceKey !== workspaceKey || !Array.isArray(parsed.terminals)) return [];
        return parsed.terminals.filter((entry): entry is string => typeof entry === "string").slice(0, TERMINAL_REPLAY_MAX_TERMINALS);
      } catch {
        return [];
      }
    },
    async save(workspaceKey, rawTerminals) {
      const terminals = rawTerminals
        .slice(-TERMINAL_REPLAY_MAX_TERMINALS)
        .map(redactReplayText)
        .filter((text) => text.trim() !== "");
      const file = fileFor(workspaceKey);
      if (terminals.length === 0) return;
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.${process.pid}.tmp`;
      const body: ReplayFile = { version: 1, workspaceKey, savedAt: Date.now(), terminals };
      await writeFile(temporary, JSON.stringify(body), { mode: 0o600 });
      await chmod(temporary, 0o600).catch(() => undefined);
      await rename(temporary, file);
    },
    async clear(workspaceKey) {
      await rm(fileFor(workspaceKey), { force: true });
    },
  };
}
