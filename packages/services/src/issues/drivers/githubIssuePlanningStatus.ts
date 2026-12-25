// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { IssueState } from "@orvlet/shared/unified-issues";
import { IssueServiceError, type TrackerDriverContext } from "../issueTrackerTypes.js";

type PlanningApi = <T>(ctx: TrackerDriverContext, operation: string, method: "POST",
  endpoint: "graphql", body: unknown) => Promise<T>;

type PlanningStatus = { id: string; name: string; category?: { state?: string } };

function isPlanningStatus(value: PlanningStatus | null | undefined): value is PlanningStatus {
  return typeof value?.id === "string" && value.id.length > 0 && value.id.length <= 120 &&
    typeof value.name === "string" && value.name.length > 0 && value.name.length <= 120;
}

export function toPlanningState(status: PlanningStatus): IssueState {
  return {
    category: status.category?.state === "CLOSED" ? "closed" : "open",
    name: status.name,
    planningStatusId: status.id,
  };
}

export async function planningStatuses(api: PlanningApi, ctx: TrackerDriverContext, number: number, operation: string) {
  const [owner, name] = ctx.scope.split("/");
  const fields = "id name category { state }";
  const result = await api<{
    errors?: unknown[];
    data?: { repository?: {
      planningStatuses?: { nodes?: Array<PlanningStatus | null> };
      issue?: { id: string; viewerCanSetStatus?: boolean; status?: PlanningStatus | null };
    } };
  }>(ctx, operation, "POST", "graphql", {
    query: `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){planningStatuses(first:50){nodes{${fields}}} issue(number:$number){id viewerCanSetStatus status{${fields}}}}}`,
    variables: { owner, name, number },
  });
  if (result?.errors?.length) return null;
  const repo = result?.data?.repository;
  const nodes = repo?.planningStatuses?.nodes;
  const statuses = Array.isArray(nodes) ? nodes.filter(isPlanningStatus) : [];
  const issue = repo?.issue;
  return { statuses, issue, status: isPlanningStatus(issue?.status) ? issue.status : null };
}

export async function setPlanningStatus(
  api: PlanningApi,
  input: TrackerDriverContext & { state: string },
  number: number,
): Promise<void> {
  const normalized = input.state.trim().toLowerCase();
  const planning = await planningStatuses(api, input, number, "setState");
  const exact = planning?.statuses.find((status) => status.id === input.state.trim());
  const choices = exact ? [exact] : planning?.statuses.filter((status) =>
    status.name.toLowerCase() === normalized,
  ) ?? [];
  const issue = planning?.issue;
  if (choices.length !== 1 || typeof issue?.id !== "string" || issue.viewerCanSetStatus !== true) {
    throw new IssueServiceError({
      code: "invalid", operation: "setState", tracker: "github",
      message: "Choose an available GitHub planning status or use open, closed, or not planned.",
    });
  }
  const result = await api<{ data?: { setIssueStatus?: object }; errors?: unknown[] }>(
    input, "setState", "POST", "graphql", {
      query: "mutation($issueId:ID!,$statusId:ID!){setIssueStatus(input:{issueId:$issueId,statusId:$statusId}){clientMutationId}}",
      variables: { issueId: issue.id, statusId: choices[0]!.id },
    },
  );
  if (result?.errors?.length || !result?.data?.setIssueStatus) {
    throw new IssueServiceError({ code: "failed", operation: "setState", tracker: "github",
      message: "GitHub refused the issue planning status change." });
  }
}
