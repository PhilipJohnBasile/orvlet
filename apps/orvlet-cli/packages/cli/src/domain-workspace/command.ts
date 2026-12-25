// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Shared command plumbing for the domain workspaces: options, output and exit codes.
import { resolve } from "node:path";
import type { RunContext } from "@orvlet/shared-types";
import type { RunDependencies } from "../cli-types.js";
import { DomainError, exitCodeFor } from "./store.js";

export interface DomainIo {
  ctx: RunContext;
  deps: RunDependencies;
  env: NodeJS.ProcessEnv;
  cwd: string;
  json: boolean;
  out(value: unknown, text: string): void;
  path(file: string): string;
}

export function domainIo(ctx: RunContext, deps: RunDependencies, json: boolean): DomainIo {
  const env = (deps.env ?? process.env) as NodeJS.ProcessEnv;
  const cwd = (deps.cwd ?? process.cwd)();
  return {
    ctx, deps, env, cwd, json,
    out: (value, text) => {
      ctx.stdout.write(json ? `${JSON.stringify(value, null, 2)}\n` : `${text}\n`);
    },
    path: (file) => resolve(cwd, file),
  };
}

export function need<T>(value: T | undefined | null | "", message: string): T {
  if (value === undefined || value === null || value === "") throw new DomainError("invalid_input", message);
  return value;
}

/** Runs a command body and maps errors to messages and exit codes (1 input, 3 refused). */
export async function runDomain(ctx: RunContext, usage: string, body: () => Promise<number>): Promise<number> {
  try {
    return await body();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.stderr.write(`${message}\n`);
    if (error instanceof DomainError && error.code === "invalid_input" && /^([a-z-]+ ){1,2}needs |^Unknown |^--/u.test(message)) {
      ctx.stderr.write(`\n${usage}`);
    }
    return exitCodeFor(error);
  }
}

export const csv = (value: string | undefined): string[] =>
  (value ?? "").split(",").map((v) => v.trim()).filter(Boolean);
