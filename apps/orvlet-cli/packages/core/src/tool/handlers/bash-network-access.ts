// Decisions for one Bash command in network allowlist mode (specs/command-sandbox.md, "Network
// allowlist"). The adapter's loopback proxy calls `decide` for every destination the command asks
// for; the order is: project deny rule, the policy's allowlist, project allow rule, this command's
// earlier answers, then a question to the user while the Bash call is still running.

import type {
  ExecutionNetworkAccessDecision,
  ExecutionNetworkAccessPort,
  ExecutionNetworkAccessRequest,
} from "@orvlet/contracts";
import {
  commandSandboxAllowlist,
  matchNetworkHost,
  type CommandSandboxPolicy,
} from "@orvlet/shared/command-sandbox";
import type { NetworkAccessAnswer, NetworkAccessApprovalPort } from "../types.js";

export interface BashNetworkAccess {
  port: ExecutionNetworkAccessPort;
  /** The Bash call returned: later requests (a background command) can no longer ask. */
  stopAsking(): void;
  /** Note for the command output naming every refused destination, or undefined. */
  refusalNote(): string | undefined;
}

const MAX_NOTED_REFUSALS = 10;

export function createBashNetworkAccess(input: {
  policy: Pick<CommandSandboxPolicy, "allowedDomains" | "networkPresets">;
  command: string;
  approval?: NetworkAccessApprovalPort;
  /** The Bash call's abort signal; a pending question is withdrawn when it fires. */
  signal?: AbortSignal;
}): BashNetworkAccess {
  const allowlist = commandSandboxAllowlist(input.policy);
  const answers = new Map<string, "once" | "deny">();
  const pending = new Map<string, Promise<NetworkAccessAnswer>>();
  const refusals = new Map<string, string>();
  let asking = true;
  let queue: Promise<unknown> = Promise.resolve();

  const log = (request: ExecutionNetworkAccessRequest, allowed: boolean, source: string) =>
    input.approval?.log({ host: request.host, port: request.port, allowed, source });

  const refuse = (
    request: ExecutionNetworkAccessRequest,
    refusal: Extract<ExecutionNetworkAccessDecision, { allowed: false }>["refusal"],
    message: string,
    source: string,
  ): ExecutionNetworkAccessDecision => {
    log(request, false, source);
    return { allowed: false, refusal, message };
  };

  const askOnce = (request: ExecutionNetworkAccessRequest, signal: AbortSignal) => {
    const existing = pending.get(request.host);
    if (existing) return existing;
    const approval = input.approval!;
    // One question per command at a time; the next host waits for the previous answer.
    const answer = queue.then(() => {
      signal.throwIfAborted();
      return (
        answers.get(request.host) ??
        approval.ask(
          {
            host: request.host,
            port: request.port,
            command: input.command,
            ...(request.protocol ? { protocol: request.protocol } : {}),
          },
          signal,
        )
      );
    });
    queue = answer.catch(() => undefined);
    pending.set(request.host, answer);
    void answer.finally(() => pending.delete(request.host)).catch(() => undefined);
    return answer;
  };

  const port: ExecutionNetworkAccessPort = {
    async decide(request, proxySignal) {
      const rules = input.approval ? await input.approval.rules() : { allow: [], deny: [] };
      if (matchNetworkHost(request.host, rules.deny)) {
        return refuse(
          request,
          "denied-by-rule",
          `network access to ${request.host} is denied by a project permission rule.`,
          "rule",
        );
      }
      const listed =
        matchNetworkHost(request.host, allowlist.exact) ?? matchNetworkHost(request.host, allowlist.patterns);
      if (listed) {
        log(request, true, "allowlist");
        // Only the user's own exact entries may reach local or private addresses.
        return {
          allowed: true,
          allowLocalAddress: listed === "exact" && allowlist.exact.includes(request.host),
        };
      }
      if (matchNetworkHost(request.host, rules.allow)) {
        log(request, true, "rule");
        return { allowed: true, allowLocalAddress: false };
      }
      const earlier = answers.get(request.host);
      if (earlier === "once") {
        log(request, true, "answer");
        return { allowed: true, allowLocalAddress: false };
      }
      if (earlier === "deny") {
        return refuse(request, "denied-by-user", `network access to ${request.host} was denied.`, "answer");
      }
      if (!asking || !input.approval) {
        return refuse(
          request,
          "blocked-by-allowlist",
          `${request.host} is not in this project's network allowlist.`,
          "no-prompt",
        );
      }
      const signal = anySignal([proxySignal, input.signal]);
      let answer: NetworkAccessAnswer;
      try {
        answer = await askOnce(request, signal);
      } catch {
        return refuse(
          request,
          "blocked-by-allowlist",
          `the question about ${request.host} was withdrawn.`,
          "cancelled",
        );
      }
      if (answer === "deny") {
        answers.set(request.host, "deny");
        return refuse(request, "denied-by-user", `network access to ${request.host} was denied.`, "answer");
      }
      if (answer === "once") answers.set(request.host, "once");
      log(request, true, "answer");
      return { allowed: true, allowLocalAddress: false };
    },
    onRefused(request, reason) {
      const key = `${request.host}:${request.port}`;
      if (!refusals.has(key)) refusals.set(key, reason);
    },
  };

  return {
    port,
    stopAsking() {
      asking = false;
    },
    refusalNote() {
      if (refusals.size === 0) return undefined;
      const lines = [...refusals.entries()]
        .slice(0, MAX_NOTED_REFUSALS)
        .map(
          ([destination, reason]) =>
            `[Command sandbox: network allowlist] Blocked network access to ${destination}: ${reason}`,
        );
      if (refusals.size > MAX_NOTED_REFUSALS) {
        lines.push(`[Command sandbox: network allowlist] ${refusals.size - MAX_NOTED_REFUSALS} more destinations were blocked.`);
      }
      lines.push(
        "Hosts can be allowed in Settings > Command sandbox, or by answering the question when a command asks.",
      );
      return lines.join("\n");
    },
  };
}

function anySignal(signals: ReadonlyArray<AbortSignal | undefined>): AbortSignal {
  const present = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  return present.length === 1 ? present[0]! : AbortSignal.any(present);
}
