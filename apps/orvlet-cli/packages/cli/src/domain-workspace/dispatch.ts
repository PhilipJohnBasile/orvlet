// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Lazy dispatch of the domain workspace commands, so the CLI start-up does not load their engines.
import type { RunContext } from "@orvlet/shared-types";
import type { RunDependencies } from "../cli-types.js";

export async function runDomainWorkspaceCommand(
  ctx: RunContext,
  command: "health" | "filings" | "legal" | "analytics" | "agents" | "site" | "sessions",
  argv: readonly string[],
  deps: RunDependencies,
): Promise<number> {
  switch (command) {
    case "health":
      return await (await import("../health-command.js")).runHealthCommand(ctx, argv, deps);
    case "filings":
      return await (await import("../filings-command.js")).runFilingsCommand(ctx, argv, deps);
    case "legal":
      return await (await import("../legal-command.js")).runLegalCommand(ctx, argv, deps);
    case "analytics":
      return await (await import("../analytics-command.js")).runAnalyticsCommand(ctx, argv, deps);
    case "agents":
      return await (await import("../agents-command.js")).runAgentsCommand(ctx, argv, deps);
    case "site":
      return await (await import("../site-command.js")).runSiteCommand(ctx, argv, deps);
    case "sessions":
      // The session catalog for programs (specs/sdk-host-control.md, row 1774): JSON in, JSON out.
      return await (await import("../sessions-command.js")).runSessionsCommand(ctx, argv, deps);
  }
}
