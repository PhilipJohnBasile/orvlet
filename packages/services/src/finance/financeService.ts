// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Local Host owner of the private financial workspace (specs/personal-finance-workspace.md, "Desktop
// dashboard"): one store file `{dataRoot}/finance/finance.json` (mode 0600, atomic rename) behind a
// file lock; every call opens the store, runs one engine operation and lets the engine persist.
// Statement files are read once (regular file, at most 10 MiB) and never watched or uploaded.
import { readFile, stat } from "node:fs/promises";
import { extname, isAbsolute, join } from "node:path";
import {
  FinanceError,
  FinanceWorkspace,
  openFinanceSession,
  parseCsvStatement,
  parseOfxStatement,
} from "@orvlet/shared/finance";
import { withFileLock } from "@orvlet/shared/node";
import type { FinanceOverview, FinanceReportResult, IFinanceService } from "./finance.js";

export class FinanceRequestError extends Error {}

const MAX_STATEMENT_BYTES = 10 * 1024 * 1024;
const KINDS = new Set(["spending", "subscriptions", "upcoming", "goals"]);

function overviewOf(ws: FinanceWorkspace): FinanceOverview {
  return { connections: ws.connections(), imports: ws.imports(), goals: ws.goals(), storedReportCount: ws.storedReports().length };
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string" || !value.trim()) throw new FinanceRequestError(`${what} is required.`);
  return value.trim();
}

/** Engine errors carry user-facing sentences; anything else stays a generic failure. */
async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof FinanceError || error instanceof FinanceRequestError) throw new FinanceRequestError(error.message);
    throw error;
  }
}

export function createFinanceService(options: { dataRoot: () => string }): IFinanceService {
  const filePath = () => join(options.dataRoot(), "finance", "finance.json");
  const withWorkspace = <T>(run: (ws: FinanceWorkspace) => Promise<T>): Promise<T> =>
    guarded(() => withFileLock(filePath(), async () => run(await FinanceWorkspace.open({ filePath: filePath() }))));

  return {
    getOverview: () => withWorkspace(async (ws) => overviewOf(ws)),
    connect: (input) =>
      withWorkspace(async (ws) => {
        await ws.connect(text(input?.label, "A label"));
        return overviewOf(ws);
      }),
    importStatement: (input) =>
      withWorkspace(async (ws) => {
        const path = text(input?.filePath, "A statement file");
        if (!isAbsolute(path)) throw new FinanceRequestError("Choose the statement file again; its path must be absolute.");
        const ext = extname(path).toLowerCase();
        if (![".csv", ".ofx", ".qfx"].includes(ext)) throw new FinanceRequestError("Statements must be .csv, .ofx or .qfx files.");
        const info = await stat(path).catch(() => null);
        if (!info?.isFile() || info.size > MAX_STATEMENT_BYTES) throw new FinanceRequestError("The statement must be a regular file of at most 10 MiB.");
        const content = await readFile(path, "utf8");
        const accountId = text(input.accountId, "An account name");
        const statement =
          ext === ".csv"
            ? parseCsvStatement(content, {
                accountId,
                ...(input.currency?.trim() ? { currency: input.currency.trim() } : {}),
                ...(input.statementDate?.trim() ? { statementDate: input.statementDate.trim() } : {}),
                ...(input.dateFormat ? { dateFormat: input.dateFormat } : {}),
                ...(input.closingBalance?.trim() ? { closingBalance: input.closingBalance.trim() } : {}),
              })
            : parseOfxStatement(content, { accountId });
        const record = await ws.importStatement(text(input.connectionId, "A connection"), statement, path.split(/[\\/]/u).at(-1) ?? path);
        return { record, overview: overviewOf(ws) };
      }),
    setGoal: (input) =>
      withWorkspace(async (ws) => {
        await ws.setGoal({
          connectionId: text(input?.connectionId, "A connection"),
          name: text(input.name, "A goal name"),
          accountId: text(input.accountId, "An account name"),
          currency: text(input.currency, "A currency"),
          target: text(input.target, "A target amount"),
        });
        return overviewOf(ws);
      }),
    disconnect: (input) =>
      withWorkspace(async (ws) => {
        const removed = await ws.disconnect(text(input?.connectionId, "A connection"));
        return { removed, overview: overviewOf(ws) };
      }),
    report: (input) =>
      withWorkspace(async (ws): Promise<FinanceReportResult> => {
        if (!input || !KINDS.has(input.kind)) throw new FinanceRequestError("Choose spending, subscriptions, upcoming or goals.");
        const temporary = input.temporary === true;
        const session = openFinanceSession(ws, { temporary, ...(input.connectionId ? { connectionIds: [input.connectionId] } : {}) });
        try {
          const result =
            input.kind === "spending"
              ? await session.spending({ ...(input.from ? { from: input.from } : {}), ...(input.to ? { to: input.to } : {}) })
              : input.kind === "subscriptions"
                ? await session.subscriptions()
                : input.kind === "upcoming"
                  ? await session.upcoming(Number.isSafeInteger(input.horizonDays) && input.horizonDays! > 0 ? input.horizonDays : 35)
                  : await session.goals();
          return { report: result.report, text: result.text, temporary, summaryPrompt: session.summaryPrompt(result) };
        } finally {
          session.close();
        }
      }),
    admitAction: (input) => withWorkspace(async (ws) => ws.admitAction(text(input?.connectionId, "A connection"), { kind: String(input.kind ?? "") })),
  };
}
