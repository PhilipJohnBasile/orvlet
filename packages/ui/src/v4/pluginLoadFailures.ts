// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Which plugin load failures the chat names (specs/plugin-load-failure-notice.md, ledger row 2557).
import type { OrvletPluginDiagnostic } from "@orvlet/shared";

export interface PluginLoadFailure {
  /** Stable key: code + plugin + message. */
  key: string;
  plugin: string;
  message: string;
}

const MAX_MESSAGE = 240;

/** Strip absolute paths from a loader message so only the plugin name and the reason are shown. */
export function sanitizePluginFailureMessage(message: string): string {
  const cleaned = message
    .replace(/(?:[A-Za-z]:)?(?:[\\/][^\s"'`:;,)]+){2,}/gu, "<path>")
    .replace(/\s+/gu, " ")
    .trim();
  return cleaned.length > MAX_MESSAGE ? `${cleaned.slice(0, MAX_MESSAGE - 1)}…` : cleaned;
}

/** Error-severity diagnostics that name a plugin, de-duplicated, in the order the loader reported them. */
export function pluginLoadFailures(diagnostics: readonly OrvletPluginDiagnostic[]): PluginLoadFailure[] {
  const seen = new Set<string>();
  const out: PluginLoadFailure[] = [];
  for (const diagnostic of diagnostics) {
    if (diagnostic.severity !== "error") continue;
    const plugin = diagnostic.pluginId?.trim() || diagnostic.pluginName?.trim() || "unknown";
    const message = sanitizePluginFailureMessage(diagnostic.message);
    const key = `${diagnostic.code}\u0000${plugin}\u0000${message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, plugin, message });
  }
  return out;
}
