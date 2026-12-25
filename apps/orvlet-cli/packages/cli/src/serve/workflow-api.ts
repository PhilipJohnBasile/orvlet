// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Authenticated ServeApi handler for owner-bound durable server workflows
// (specs/server-workflows.md, "External HTTP, CLI, and MCP control transports").
import { ZodError } from "zod";
import type { ServerWorkflowEngine } from "@orvlet/services/server-workflows";
import { requireFeature, requireWorkspace, type AccessGrant } from "./access-policy.js";
import type { Principal, ServeAuthenticator } from "./auth.js";
import { ServeApiError } from "./errors.js";
import { workflowCommand, workflowCommands } from "../workflow-command.js";

const WORKFLOW_READ_METHODS = new Set([
  "workflows.list",
  "workflows.show",
  "workflows.questions",
  "workflows.hooks",
  "workflows.kv.list",
  "workflows.kv.get",
]);

const WORKFLOW_WRITE_METHODS = new Set([
  "workflows.start",
  "workflows.resume",
  "workflows.cancel",
  "workflows.signal",
  "workflows.questions.answer",
  "workflows.kv.set",
  "workflows.kv.delete",
]);

export function isWorkflowApiMethod(method: string): boolean {
  return WORKFLOW_READ_METHODS.has(method) || WORKFLOW_WRITE_METHODS.has(method);
}

function mapWorkflowError(error: unknown): ServeApiError {
  if (error instanceof ServeApiError) return error;
  if (error instanceof ZodError) {
    const issue = error.issues[0];
    return new ServeApiError("invalid_params", `${issue?.path.join(".") || "params"}: ${issue?.message ?? "invalid"}`);
  }
  const message = error instanceof Error ? error.message : String(error);
  if (message === "Unknown workflow") return new ServeApiError("not_found", message);
  if (message === "Workflow workspace lease ended") return new ServeApiError("unavailable", message);
  if (
    message === "Invalid workflow transition" ||
    message === "Stale question" ||
    message === "Sleep deadline pending" ||
    message === "Inactive webhook" ||
    message === "Signal buffer full" ||
    message === "Immutable workflow version" ||
    message === "Stale workflow version" ||
    message === "Webhook clock moved backward" ||
    message === "Webhook rate limit"
  ) {
    return new ServeApiError("conflict", message);
  }
  return new ServeApiError("invalid_params", message);
}

export async function handleWorkflowApiCall(
  deps: { auth: ServeAuthenticator; workflowEngine?: ServerWorkflowEngine },
  principal: Principal,
  access: AccessGrant,
  method: string,
  params: unknown,
): Promise<unknown> {
  const engine = deps.workflowEngine;
  if (!engine) {
    throw new ServeApiError("not_found", "Durable workflows are not enabled on this server.");
  }
  const isRead = WORKFLOW_READ_METHODS.has(method);
  deps.auth.requireRole(principal, isRead ? "view" : "start");
  requireFeature(access, isRead ? "runs.view" : method === "workflows.start" ? "runs.start" : "runs.control");
  requireWorkspace(access, engine.workspace);

  try {
    switch (method) {
      case "workflows.list":
        return { workspaceKey: engine.workspace, runs: await workflowCommand(engine, "list", params) };
      case "workflows.start":
        return { run: await workflowCommand(engine, "start", params) };
      case "workflows.show": {
        const run = await workflowCommand(engine, "show", params);
        if (!run) throw new ServeApiError("not_found", "Workflow run not found.");
        return { run };
      }
      case "workflows.resume":
        return { run: await workflowCommand(engine, "resume", params) };
      case "workflows.cancel":
        return { run: await workflowCommand(engine, "cancel", params) };
      case "workflows.signal":
        await workflowCommand(engine, "signal", params);
        return { accepted: true };
      case "workflows.questions":
        return { questions: await workflowCommand(engine, "questions", params) };
      case "workflows.questions.answer": {
        const parsed = workflowCommands.questions.parse(params);
        if (!("id" in parsed)) throw new ServeApiError("invalid_params", "id, questionId, and answer are required.");
        return { run: await workflowCommand(engine, "questions", parsed) };
      }
      case "workflows.hooks":
        return { hooks: await workflowCommand(engine, "hooks", params) };
      case "workflows.kv.list": {
        const input = params as { namespace?: unknown };
        return { entries: await workflowCommand(engine, "store", { op: "list", namespace: input.namespace }) };
      }
      case "workflows.kv.get": {
        const input = params as { namespace?: unknown; name?: unknown };
        const value = await workflowCommand(engine, "store", { op: "get", namespace: input.namespace, name: input.name });
        return { found: value !== undefined, value: value ?? null };
      }
      case "workflows.kv.set": {
        const input = params as { namespace?: unknown; name?: unknown; value?: unknown };
        await workflowCommand(engine, "store", { op: "set", namespace: input.namespace, name: input.name, value: input.value });
        return { stored: true };
      }
      case "workflows.kv.delete": {
        const input = params as { namespace?: unknown; name?: unknown };
        await workflowCommand(engine, "store", { op: "delete", namespace: input.namespace, name: input.name });
        return { deleted: true };
      }
      default:
        throw new ServeApiError("not_found", `Unknown method ${method}.`);
    }
  } catch (error) {
    throw mapWorkflowError(error);
  }
}
