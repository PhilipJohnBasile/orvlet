// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Top-level `orvlet workflow <cmd> [JSON]` light command speaking authenticated loopback HTTP
// to `orvlet serve` (/v1/workflows/*, specs/server-workflows.md, row 3287).
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { key } from "@orvlet/shared/server-workflows";
import { resolveServeToken } from "./serve/api-command.js";
import { serveStateDir } from "./serve/config-files.js";
import { workflowCommands, type WorkflowCommand } from "./workflow-command.js";

const empty = z.strictObject({});
const byId = z.strictObject({ id: key });

export const WORKFLOW_CLI_USAGE =
  "Usage: orvlet workflow <start|list|show|signal|resume|cancel|questions|hooks|store> [JSON] [--url <http://127.0.0.1:4747>] [--token-file <path>]\n";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function assertLoopbackUrl(raw: string): string {
  const parsed = new URL(raw);
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    throw new Error("Workflow CLI only connects to a loopback server URL (127.0.0.1, localhost, or [::1]).");
  }
  return raw.replace(/\/+$/u, "");
}

async function resolveWorkflowServeUrl(explicit: string | undefined, env: NodeJS.ProcessEnv): Promise<string> {
  if (explicit) return assertLoopbackUrl(explicit);
  const fromEnv = env.ORVLET_SERVE_URL?.trim();
  if (fromEnv) return assertLoopbackUrl(fromEnv);
  const text = await readFile(join(serveStateDir(env), "server.json"), "utf8").catch(() => "");
  const discovered = text ? (JSON.parse(text) as { url?: string }).url : undefined;
  if (!discovered) throw new Error("No running `orvlet serve` URL found; pass --url or set ORVLET_SERVE_URL.");
  return assertLoopbackUrl(discovered);
}

async function callWorkflowHttp(
  baseUrl: string,
  token: string,
  method: string,
  path: string,
  body?: unknown,
  allowNotFound = false,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok && !(allowNotFound && response.status === 404)) {
    const message = (data.error as { message?: string } | undefined)?.message ?? response.statusText;
    throw new Error(message || `Workflow HTTP request failed (${response.status})`);
  }
  return { status: response.status, data };
}

export async function runWorkflowCommandOverHttp(
  baseUrl: string,
  token: string,
  argv: readonly string[],
): Promise<unknown> {
  const [command, json] = argv;
  if (!command || !Object.hasOwn(workflowCommands, command) || argv.length > 2) {
    throw new Error("Expected workflow <command> [JSON object]");
  }
  const rawArgs = json === undefined ? {} : (JSON.parse(json) as unknown);
  switch (command as WorkflowCommand) {
    case "start": {
      const a = workflowCommands.start.parse(rawArgs);
      const { data } = await callWorkflowHttp(baseUrl, token, "POST", "/v1/workflows/runs", a);
      return data.run;
    }
    case "list": {
      empty.parse(rawArgs);
      const { data } = await callWorkflowHttp(baseUrl, token, "GET", "/v1/workflows/runs");
      return data.runs;
    }
    case "hooks": {
      empty.parse(rawArgs);
      const { data } = await callWorkflowHttp(baseUrl, token, "GET", "/v1/workflows/hooks");
      return data.hooks;
    }
    case "show": {
      const a = byId.parse(rawArgs);
      const { status, data } = await callWorkflowHttp(
        baseUrl,
        token,
        "GET",
        `/v1/workflows/runs/${encodeURIComponent(a.id)}`,
        undefined,
        true,
      );
      return status === 404 ? null : data.run;
    }
    case "resume":
    case "cancel": {
      const a = byId.parse(rawArgs);
      const { data } = await callWorkflowHttp(
        baseUrl,
        token,
        "POST",
        `/v1/workflows/runs/${encodeURIComponent(a.id)}/${command}`,
        {},
      );
      return data.run;
    }
    case "signal": {
      const a = workflowCommands.signal.parse(rawArgs);
      await callWorkflowHttp(baseUrl, token, "POST", "/v1/workflows/signals", a);
      return null;
    }
    case "questions": {
      const a = workflowCommands.questions.parse(rawArgs);
      if ("id" in a) {
        const { data } = await callWorkflowHttp(
          baseUrl,
          token,
          "POST",
          `/v1/workflows/runs/${encodeURIComponent(a.id)}/questions/${encodeURIComponent(a.questionId)}/answer`,
          { answer: a.answer },
        );
        return data.run;
      }
      const { data } = await callWorkflowHttp(baseUrl, token, "GET", "/v1/workflows/questions");
      return data.questions;
    }
    case "store": {
      const a = workflowCommands.store.parse(rawArgs);
      const ns = encodeURIComponent(a.namespace);
      if (a.op === "list") {
        const { data } = await callWorkflowHttp(baseUrl, token, "GET", `/v1/workflows/kv/${ns}`);
        return data.entries;
      }
      const keyName = encodeURIComponent(a.name);
      if (a.op === "get") {
        const { data } = await callWorkflowHttp(baseUrl, token, "GET", `/v1/workflows/kv/${ns}/${keyName}`);
        return data.found === true ? data.value : null;
      }
      if (a.op === "set") {
        await callWorkflowHttp(baseUrl, token, "PUT", `/v1/workflows/kv/${ns}/${keyName}`, { value: a.value });
        return null;
      }
      await callWorkflowHttp(baseUrl, token, "DELETE", `/v1/workflows/kv/${ns}/${keyName}`);
      return null;
    }
  }
}

export interface WorkflowHttpCliCommandContext {
  readonly argv: readonly string[];
  readonly stdout: NodeJS.WritableStream;
  readonly stderr: NodeJS.WritableStream;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: () => string;
}

/** Top-level `orvlet workflow <cmd> [JSON]` light command talking to authenticated loopback `orvlet serve`. */
export async function runWorkflowHttpCliCommand(context: WorkflowHttpCliCommandContext): Promise<number> {
  const positionals: string[] = [];
  let url: string | undefined;
  let tokenFile: string | undefined;
  for (let i = 0; i < context.argv.length; i += 1) {
    const arg = context.argv[i]!;
    if (arg === "--help" || arg === "-h") {
      context.stdout.write(WORKFLOW_CLI_USAGE);
      return 0;
    }
    if (arg === "--url" || arg.startsWith("--url=")) {
      const value = arg.startsWith("--url=") ? arg.slice(6) : context.argv[++i];
      if (!value) {
        context.stderr.write(`--url requires a value.\n${WORKFLOW_CLI_USAGE}`);
        return 2;
      }
      url = value;
      continue;
    }
    if (arg === "--token-file" || arg.startsWith("--token-file=")) {
      const value = arg.startsWith("--token-file=") ? arg.slice(13) : context.argv[++i];
      if (!value) {
        context.stderr.write(`--token-file requires a value.\n${WORKFLOW_CLI_USAGE}`);
        return 2;
      }
      tokenFile = value;
      continue;
    }
    positionals.push(arg);
  }
  if (positionals.length === 0) {
    context.stderr.write(WORKFLOW_CLI_USAGE);
    return 2;
  }
  try {
    const baseUrl = await resolveWorkflowServeUrl(url, context.env);
    const token = tokenFile
      ? (await readFile(resolve(context.cwd(), tokenFile), "utf8")).trim()
      : await resolveServeToken(context.env);
    const result = await runWorkflowCommandOverHttp(baseUrl, token, positionals);
    context.stdout.write(`${JSON.stringify(result ?? null)}\n`);
    return 0;
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : "Workflow command failed"}\n`);
    return 1;
  }
}
