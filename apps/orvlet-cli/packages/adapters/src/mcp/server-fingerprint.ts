// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// What an "Always allow" decision for an MCP tool is pinned to besides the tool's own definition: the
// command a stdio server runs, or the URL of a remote one (specs/tool-approvals.md, "When the server
// behind an always-allowed tool changes"). Environment variables, headers, working directory and sign-in
// settings are not part of it, so rotating a token never revokes a decision.
import { createHash } from "node:crypto";
import type { McpServerConfig } from "@orvlet/contracts";

/** sha256 (hex) of the transport and its command with arguments, or its URL. */
export function mcpServerFingerprint(config: McpServerConfig): string {
  const identity =
    config.type === "stdio"
      ? { type: "stdio", command: config.command, args: config.args ?? [] }
      : { type: config.type, url: config.url };
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}
