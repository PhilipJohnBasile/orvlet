// Executes one explicitly approved proactive watcher action (specs/proactive-watcher.md, row 1757).
// Never called during a check; only `send` actions run, and `pay` / `sign` / `delete` fail closed.
import { randomUUID } from "node:crypto";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import {
  orvletAccountConnectorRequestParamsSchema,
  type AccountConnectorSummary,
  type AccountWriteRequest,
} from "@orvlet/shared/account-connectors";
import {
  proactiveWatcherActionIdempotencyKey,
  proactiveWatcherWorkspaceKey,
  validateProactiveWatcherActionApproval,
  type ProactiveWatcherFile,
  type ProactiveWatcherPendingAction,
  type ProactiveWatcherRoom,
} from "@orvlet/shared/proactive-watcher";
import type {
  AccountConnectorAgentHost,
  AccountConnectorSummariesHost,
} from "../account-connectors/accountConnectors.js";
import { isPreConnectTransportError } from "../account-connectors/accountErrors.js";
import type { ProactiveWatcherActionStatusView } from "./proactiveWatcher.js";
import { deliverProactiveWatcherAction } from "./proactiveWatcherDelivery.js";

export class ProactiveWatcherActionError extends Error {
  readonly outcomeUncertain: boolean;

  constructor(message: string, options?: { outcomeUncertain?: boolean }) {
    super(message);
    this.name = "ProactiveWatcherActionError";
    this.outcomeUncertain = options?.outcomeUncertain ?? false;
  }
}

export function isActionOutcomeUncertain(error: unknown): boolean {
  return error instanceof ProactiveWatcherActionError && error.outcomeUncertain;
}

function isRemoteIdentityValue(identity: string | undefined): boolean {
  const clean = identity?.trim();
  return Boolean(
    clean &&
      (isRemoteWorkspaceIdentity(clean) ||
        /^(?:remote|ssh|wsl|docker):/iu.test(clean) ||
        /^[a-z][a-z0-9+.-]*:\/\//iu.test(clean)),
  );
}

export function watcherWorkspaceBinding(room: ProactiveWatcherRoom | null | undefined): {
  workspaceKey: string;
  workspace: { workspacePath: string; workspaceKey: string; workspaceIdentity?: string };
} | null {
  if (!room) return null;
  const workspacePath = room.workspacePath.trim();
  if (!workspacePath) return null;
  const identity = room.workspaceIdentity?.trim();
  if (isRemoteIdentityValue(identity)) return null;
  const workspaceKey = identity || workspacePath;
  return {
    workspaceKey,
    workspace: {
      workspacePath,
      workspaceKey,
      ...(identity ? { workspaceIdentity: identity } : {}),
    },
  };
}

function slackChannelAllowed(summary: AccountConnectorSummary, channelId: string): boolean {
  return summary.resources.some(
    (resource) => resource === `channel/${channelId}` || resource.startsWith(`channel/${channelId} `),
  );
}

export async function verifyProactiveWatcherActionBeforeDispatch(params: {
  file: Pick<ProactiveWatcherFile, "room">;
  action: ProactiveWatcherPendingAction;
  summariesFor?: AccountConnectorSummariesHost;
}): Promise<{ ok: true; senderIdentity?: string } | { ok: false; message: string; senderIdentity?: string }> {
  const { file, action, summariesFor } = params;

  const target = action.target;
  const pinnedIdentity =
    target?.type === "account_mail" || target?.type === "account_slack" ? target.accountIdentity : undefined;

  let liveSummary: AccountConnectorSummary | undefined;
  if (summariesFor && (target?.type === "account_mail" || target?.type === "account_slack")) {
    const lookupKey = action.origin?.workspaceKey ?? (file.room ? proactiveWatcherWorkspaceKey(file.room) : "");
    if (lookupKey) {
      const summaries = await summariesFor(lookupKey);
      liveSummary = summaries.find((candidate) => candidate.id === target.accountId);
    }
  }
  const liveSender = (liveSummary?.senderIdentity ?? liveSummary?.identity)?.trim();

  const approvalProblem = validateProactiveWatcherActionApproval(file, action);
  if (approvalProblem) {
    return {
      ok: false,
      message: approvalProblem,
      ...(liveSender ?? pinnedIdentity ? { senderIdentity: liveSender ?? pinnedIdentity } : {}),
    };
  }

  if (action.kind !== "send") {
    return {
      ok: false,
      message: "This action cannot run on this host.",
      ...(liveSender ?? pinnedIdentity ? { senderIdentity: liveSender ?? pinnedIdentity } : {}),
    };
  }

  if (!target || target.type === "room") {
    if (!action.body?.trim()) {
      return { ok: false, message: "This action has no exact message to send." };
    }
    return { ok: true };
  }

  if (!summariesFor) {
    return { ok: true, ...(pinnedIdentity ? { senderIdentity: pinnedIdentity } : {}) };
  }

  const originSummaries =
    action.origin && file.room && proactiveWatcherWorkspaceKey(file.room) === action.origin.workspaceKey
      ? liveSummary
      : (await summariesFor(action.origin!.workspaceKey)).find((candidate) => candidate.id === target.accountId);

  if (!originSummaries) {
    return {
      ok: false,
      message: `The account "${target.accountLabel}" is no longer available or enabled for ${action.origin!.workspaceKey}; nothing was sent.`,
      ...(pinnedIdentity ? { senderIdentity: pinnedIdentity } : {}),
    };
  }

  const sender = (originSummaries.senderIdentity ?? originSummaries.identity)?.trim();
  const neededWrite = target.type === "account_mail" ? "mail_send" : "slack_post";
  if (!originSummaries.writes.includes(neededWrite)) {
    return {
      ok: false,
      message: `The account "${originSummaries.label}" no longer allows ${neededWrite}; nothing was sent.`,
      ...(sender ? { senderIdentity: sender } : {}),
    };
  }
  if (target.type === "account_slack" && !slackChannelAllowed(originSummaries, target.channel)) {
    return {
      ok: false,
      message: `Channel #${target.channelLabel} (${target.channel}) is no longer enabled on "${originSummaries.label}"; nothing was sent.`,
      ...(sender ? { senderIdentity: sender } : {}),
    };
  }
  if (!sender || sender !== target.accountIdentity) {
    return {
      ok: false,
      message: `The sender identity for "${originSummaries.label}" changed since this action was proposed (pinned ${target.accountIdentity}, now ${sender ?? "not signed in"}); decline it and run Check now.`,
      ...(sender ? { senderIdentity: sender } : {}),
    };
  }
  if (!originSummaries.revision || originSummaries.revision !== target.accountRevision) {
    return {
      ok: false,
      message: `The configuration or credentials of "${originSummaries.label}" changed since this action was proposed; decline it and run Check now.`,
      senderIdentity: sender,
    };
  }

  return { ok: true, senderIdentity: sender };
}

export async function inspectProactiveWatcherActions(params: {
  file: ProactiveWatcherFile | null;
  summariesFor?: AccountConnectorSummariesHost;
  activeActionIds?: ReadonlySet<string>;
  uncertainErrors?: ReadonlyMap<string, string>;
}): Promise<Record<string, ProactiveWatcherActionStatusView>> {
  const { file, summariesFor, activeActionIds, uncertainErrors } = params;
  if (!file || file.pendingActions.length === 0) return {};

  const summaryCache = new Map<string, Promise<AccountConnectorSummary[]>>();
  const cachedSummariesFor: AccountConnectorSummariesHost | undefined = summariesFor
    ? (projectKey: string) => {
        let pending = summaryCache.get(projectKey);
        if (!pending) {
          pending = summariesFor(projectKey).catch(() => []);
          summaryCache.set(projectKey, pending);
        }
        return pending;
      }
    : undefined;

  const statuses: Record<string, ProactiveWatcherActionStatusView> = {};
  for (const action of file.pendingActions) {
    const pinnedIdentity =
      action.target?.type === "account_mail" || action.target?.type === "account_slack"
        ? action.target.accountIdentity
        : undefined;
    const latchedError = uncertainErrors?.get(action.id);
    if (latchedError) {
      statuses[action.id] = {
        ...(pinnedIdentity ? { senderIdentity: pinnedIdentity, pinnedIdentity } : {}),
        warning: latchedError,
        canApprove: false,
      };
      continue;
    }
    if (action.dispatch?.state === "in_flight") {
      statuses[action.id] = {
        ...(pinnedIdentity ? { senderIdentity: pinnedIdentity, pinnedIdentity } : {}),
        warning: activeActionIds?.has(action.id)
          ? "This action is currently being sent; wait for the attempt to finish."
          : (action.dispatch.error ??
            "A previous send attempt was interrupted before completion could be recorded; automatic retry is blocked so Orvlet will not send twice. Check the destination and click Decline to clear it."),
        canApprove: false,
      };
      continue;
    }
    if (action.kind !== "send") {
      statuses[action.id] = {
        ...(pinnedIdentity ? { senderIdentity: pinnedIdentity, pinnedIdentity } : {}),
        canApprove: false,
      };
      continue;
    }
    const verified = await verifyProactiveWatcherActionBeforeDispatch({
      file,
      action,
      ...(cachedSummariesFor ? { summariesFor: cachedSummariesFor } : {}),
    });
    statuses[action.id] = {
      ...(verified.senderIdentity ? { senderIdentity: verified.senderIdentity } : {}),
      ...(pinnedIdentity ? { pinnedIdentity } : {}),
      ...(!verified.ok ? { warning: verified.message } : {}),
      canApprove: verified.ok,
    };
  }
  return statuses;
}

export async function executeProactiveWatcherAction(params: {
  action: ProactiveWatcherPendingAction;
  room: ProactiveWatcherRoom;
  dataRoot: string;
  idempotencyKey?: string;
  accountConnector?: AccountConnectorAgentHost;
  summariesFor?: AccountConnectorSummariesHost;
  now?: () => number;
}): Promise<void> {
  const { action, room, dataRoot, idempotencyKey, accountConnector, summariesFor, now } = params;
  if (action.kind !== "send") {
    throw new ProactiveWatcherActionError("This action cannot run on this host.", { outcomeUncertain: false });
  }
  const { dispatch: _activeDispatch, ...actionWithoutDispatch } = action;
  const verified = await verifyProactiveWatcherActionBeforeDispatch({
    file: { room },
    action: actionWithoutDispatch,
    ...(summariesFor ? { summariesFor } : {}),
  });
  if (!verified.ok) {
    throw new ProactiveWatcherActionError(verified.message, { outcomeUncertain: false });
  }

  const key = idempotencyKey ?? proactiveWatcherActionIdempotencyKey(action);
  const target = action.target;
  if (!target || target.type === "room") {
    try {
      await deliverProactiveWatcherAction({
        dataRoot,
        room,
        body: action.body!,
        idempotencyKey: key,
        ...(now ? { now } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "The action failed.";
      const definitePreWrite = /does not exist or is archived|is full/iu.test(message);
      throw new ProactiveWatcherActionError(message, { outcomeUncertain: !definitePreWrite });
    }
    return;
  }

  if (!accountConnector) {
    throw new ProactiveWatcherActionError("This action cannot run on this host.", { outcomeUncertain: false });
  }
  const binding = watcherWorkspaceBinding(room);
  if (!binding) {
    throw new ProactiveWatcherActionError("Connected account actions cannot run in a remote workspace.", {
      outcomeUncertain: false,
    });
  }

  const request: AccountWriteRequest =
    target.type === "account_mail"
      ? {
          operation: "mail_send",
          to: target.to,
          ...(target.cc && target.cc.length > 0 ? { cc: target.cc } : {}),
          subject: target.subject,
          body: target.body,
          idempotencyKey: key,
        }
      : {
          operation: "slack_post",
          channel: target.channel,
          text: target.text,
        };

  let connectorParams;
  try {
    connectorParams = orvletAccountConnectorRequestParamsSchema.parse({
      requestId: `proactive-watcher-write-${randomUUID()}`,
      sessionId: "proactive-watcher",
      workspace: binding.workspace,
      account: target.accountId,
      expectedSenderIdentity: target.accountIdentity,
      expectedRevision: target.accountRevision,
      call: { tool: "write", request },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "The action request is invalid.";
    throw new ProactiveWatcherActionError(message, { outcomeUncertain: false });
  }

  let response;
  try {
    response = await accountConnector(connectorParams, { workspaceKey: binding.workspaceKey, remote: false });
  } catch (error) {
    const message = error instanceof Error ? error.message : "The action failed.";
    throw new ProactiveWatcherActionError(message, { outcomeUncertain: !isPreConnectTransportError(error) });
  }
  if (!response.ok) {
    throw new ProactiveWatcherActionError(response.message, {
      outcomeUncertain: response.outcomeUncertain === true,
    });
  }
}
