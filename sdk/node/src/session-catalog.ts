// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// OrvletSessionCatalog (ledger row 1774, specs/sdk-host-control.md): list, inspect, rename, tag, fork
// and delete stored sessions without starting an agent. Each call runs `orvlet sessions <op>`, which
// opens the session database, answers one JSON request and exits: no model, no ACP connection.
import { spawn } from "node:child_process";
import { resolveOrvletCommand } from "./resolve-command.js";

/** The kinds of session a catalog lists and filters by. */
export type SessionSource =
  | "interactive"
  | "fork"
  | "selection_side_chat"
  | "workflow_parent"
  | "workflow_child"
  | "subagent_child"
  | "nested_workflow_child";

export interface CatalogSession {
  sessionId: string;
  title: string;
  directory: string;
  source: SessionSource;
  parentSessionId?: string;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
  tags: string[];
}

export interface CatalogMessage {
  id: string;
  role: "user" | "assistant";
  createdAt: string;
  /** A model-only or synthetic message (reminders, queue notices, subagent notices). */
  system: boolean;
  text: string;
  parts: Array<{ type: string; [key: string]: unknown }>;
}

export interface CatalogSubagent extends CatalogSession {
  messages: CatalogMessage[];
}

export interface ListSessionsQuery {
  /** A folder (absolute); omit for every folder. */
  directory?: string;
  /** Session kinds; default is the root kinds (`interactive`, `fork`). */
  source?: readonly SessionSource[];
  tag?: string;
  includeArchived?: boolean;
  /** Page size, 1-500 (default 50). */
  limit?: number;
  /** The `nextCursor` of the previous page. */
  cursor?: string;
}

export class OrvletSessionCatalogError extends Error {
  constructor(
    readonly code: "not_found" | "invalid" | "busy" | "unsupported" | "failed",
    message: string,
  ) {
    super(message);
    this.name = "OrvletSessionCatalogError";
  }
}

export interface OrvletSessionCatalogOptions {
  /** The command that starts Orvlet (default: `ORVLET_CLI`, `orvlet` on the PATH or the installed app). */
  command?: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Give up on one call after this long (default 60 s). */
  timeoutMs?: number;
}

export class OrvletSessionCatalog {
  constructor(private readonly options: OrvletSessionCatalogOptions = {}) {}

  /** A page of stored sessions, newest first, filtered by folder, kind and tag. */
  list(query: ListSessionsQuery = {}): Promise<{ sessions: CatalogSession[]; nextCursor?: string }> {
    return this.call("list", query);
  }

  /** Pages through every matching session. */
  async *listAll(query: Omit<ListSessionsQuery, "cursor"> = {}): AsyncGenerator<CatalogSession> {
    let cursor: string | undefined;
    do {
      const page = await this.list({ ...query, ...(cursor ? { cursor } : {}) });
      yield* page.sessions;
      cursor = page.nextCursor;
    } while (cursor);
  }

  /** One session's metadata and messages; `includeSystemMessages` adds model-only and synthetic ones. */
  get(sessionId: string, options: { includeSystemMessages?: boolean } = {}): Promise<{ session: CatalogSession; messages: CatalogMessage[] }> {
    return this.call("get", { sessionId, ...(options.includeSystemMessages ? { includeSystemMessages: true } : {}) });
  }

  /** The subagents of a session with their transcripts; each has `parentSessionId`. */
  subagents(sessionId: string): Promise<{ sessionId: string; subagents: CatalogSubagent[] }> {
    return this.call("subagents", { sessionId });
  }

  rename(sessionId: string, title: string): Promise<{ session: CatalogSession }> {
    return this.call("rename", { sessionId, title });
  }

  /** Sets (default), adds or removes tags; returns the session's tags afterwards. */
  tag(sessionId: string, tags: readonly string[], mode: "set" | "add" | "remove" = "set"): Promise<{ sessionId: string; tags: string[] }> {
    return this.call("tag", { sessionId, tags, mode });
  }

  /** Copies a session (through `atMessageId` when given) into a new session; the original is untouched. */
  fork(sessionId: string, options: { atMessageId?: string; title?: string } = {}): Promise<{ sessionId: string; copiedMessageCount: number; forkedFrom: string }> {
    return this.call("fork", { sessionId, ...options });
  }

  /** Deletes a session and its subagent transcripts; refused while an agent has the session open. */
  delete(sessionId: string): Promise<{ deleted: string[] }> {
    return this.call("delete", { sessionId });
  }

  private async call<T>(op: string, body: object): Promise<T> {
    const env = this.options.env ?? process.env;
    const resolved = this.options.command ? { command: this.options.command } : await resolveOrvletCommand(env);
    const [file, ...args] = [...resolved.command, "sessions", op];
    const child = spawn(file!, args, {
      env: "env" in resolved && resolved.env ? { ...env, ...resolved.env } : env,
      ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
      stdio: ["pipe", "pipe", "ignore"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), this.options.timeoutMs ?? 60_000);
    timer.unref();
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
      child.stdin.on("error", () => undefined);
      child.stdin.end(JSON.stringify(body));
    }).finally(() => clearTimeout(timer));
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout.trim().split("\n").at(-1) ?? "");
    } catch {
      throw new OrvletSessionCatalogError("failed", `The session catalog did not answer (exit code ${code}).`);
    }
    const failure = (parsed as { error?: { code?: string; message?: string } } | null)?.error;
    if (failure) {
      const known = ["not_found", "invalid", "busy", "unsupported"] as const;
      const kind = known.find((value) => value === failure.code) ?? "failed";
      throw new OrvletSessionCatalogError(kind, String(failure.message ?? "The session catalog refused the request."));
    }
    if (code !== 0) throw new OrvletSessionCatalogError("failed", `The session catalog failed (exit code ${code}).`);
    return parsed as T;
  }
}
