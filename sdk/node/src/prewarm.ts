// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Prewarmed agent process (specs/sdk-embedding.md, "Prewarmed agent process"; ledger row 1871).
// `prewarmAgent()` starts `orvlet acp` and completes the ACP `initialize` handshake before the
// folder or the session is known. `claim()` later binds the spare to one folder and the
// per-session options, so the first turn does not wait for the process to start. A spare that is
// never claimed is ended when the host program exits.
import { OrvletAcpClient, type OrvletAcpClientOptions } from "./acp-client.js";
import { OrvletAcpError } from "./acp-error.js";
import type { OrvletInlineDefinitions } from "./inline-definitions.js";
import type { ApprovalHandler } from "./permission-callback.js";

/** What cannot change after the process started: how the agent is found, run and where it stores sessions. */
export type OrvletPrewarmOptions = Omit<OrvletAcpClientOptions, "approvalHandler">;

/** The per-session options a spare is bound to when it is claimed. */
export type OrvletClaimInput = {
  /** Absolute path of the session's folder. */
  cwd: string;
  approvalHandler?: ApprovalHandler;
  agentProfile?: string;
  permissionProfile?: string;
  mcpServers?: unknown[];
} & OrvletInlineDefinitions;

export interface OrvletClaimedAgent {
  client: OrvletAcpClient;
  sessionId: string;
  modeId: string;
}

const unclaimed = new Set<PrewarmedOrvletAgent>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // "exit" handlers are synchronous: end every spare nobody claimed (the watchdog also ends them
  // if this process is killed without running its handlers).
  process.once("exit", () => {
    for (const spare of unclaimed) spare.terminateNow();
    unclaimed.clear();
  });
}

/** An initialized agent process waiting for a folder and a session. */
export class PrewarmedOrvletAgent {
  private claimed = false;
  private closed = false;

  private constructor(private readonly client: OrvletAcpClient) {}

  /** Starts the process and the ACP handshake. Prefer {@link prewarmAgent}. */
  static async start(options: OrvletPrewarmOptions = {}): Promise<PrewarmedOrvletAgent> {
    const client = await OrvletAcpClient.start(options);
    // A spare never keeps the host alive and never answers an approval: deny until it is claimed.
    client.holdAsSpare(true);
    const spare = new PrewarmedOrvletAgent(client);
    unclaimed.add(spare);
    installExitHook();
    return spare;
  }

  /** Process id of the spare (also its process group), for diagnostics. */
  get pid(): number | undefined {
    return this.client.pid;
  }

  /** Whether the spare is still waiting: not claimed, not closed and its process alive. */
  get available(): boolean {
    return !this.claimed && !this.closed && !this.client.hasExited;
  }

  /**
   * Binds the spare to a folder and the per-session options and opens the session. A spare is
   * claimed once; claiming a closed, claimed or ended spare fails without touching anything else.
   */
  async claim(input: OrvletClaimInput): Promise<OrvletClaimedAgent> {
    if (this.claimed) throw new OrvletAcpError(-32602, "This prewarmed agent was already claimed.");
    if (this.closed || this.client.hasExited) throw new OrvletAcpError(-32603, "This prewarmed agent has ended.");
    this.claimed = true;
    unclaimed.delete(this);
    this.client.holdAsSpare(false);
    this.client.setApprovalHandler(input.approvalHandler);
    const { approvalHandler: _handler, ...sessionInput } = input;
    try {
      const session = await this.client.newSession(sessionInput);
      return { client: this.client, ...session };
    } catch (error) {
      await this.client.close();
      throw error;
    }
  }

  /** Ends an unclaimed spare. A claimed one belongs to the claimer: close its client instead. */
  async close(): Promise<void> {
    if (this.claimed || this.closed) return;
    this.closed = true;
    unclaimed.delete(this);
    await this.client.close();
  }

  /** @internal Synchronous end for the process exit hook. */
  terminateNow(): void {
    this.closed = true;
    this.client.killNow();
  }
}

/** Starts a spare agent process: see {@link PrewarmedOrvletAgent.claim}. */
export function prewarmAgent(options: OrvletPrewarmOptions = {}): Promise<PrewarmedOrvletAgent> {
  return PrewarmedOrvletAgent.start(options);
}

/** Ends every spare nobody claimed yet (for orderly shutdown before the process exits). */
export async function closeUnclaimedSpares(): Promise<void> {
  await Promise.all([...unclaimed].map((spare) => spare.close()));
}

/** Number of spares waiting to be claimed. */
export function unclaimedSpareCount(): number {
  return unclaimed.size;
}
