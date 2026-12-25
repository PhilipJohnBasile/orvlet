// The part of an Orvlet app the ACP server uses (specs/acp.md).
import type { OrvletApp } from "../app/types.js";

/** The part of an Orvlet app the ACP server uses. */
export type AcpApp = Pick<
  OrvletApp,
  "sessionId" | "submitPrompt" | "steerTurn" | "loadSessionTranscript"
> &
  Partial<
    Pick<
      OrvletApp,
      | "readContextReportInput"
      | "listModels"
      | "getModel"
      | "listPlugins"
      | "getSkillCatalog"
      | "listMcpServers"
    >
  > & {
    close?: OrvletApp["close"];
    runtime: Pick<
      OrvletApp["runtime"],
      "getMode" | "getPlanEnabled" | "setExecutionState" | "subscribeEvents"
    > &
      Partial<
        Pick<
          OrvletApp["runtime"],
          | "appendContextItems"
          | "listSessionTurns"
          | "forkSessionAtMessageGuarded"
          | "updateConfig"
          | "listToolNames"
          | "getProjection"
          | "getSessionEventStore"
          | "mcpControl"
          | "loadDeferredToolCalls"
          | "listDeferredToolCalls"
          | "decideDeferredToolCall"
          | "deferredDecisionsNote"
        >
      >;
  };
