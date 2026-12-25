// `orvlet finance` (specs/personal-finance-workspace.md): a private, read-only financial workspace
// over statement files the user selects. No network, no agent runtime, no account credentials.
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { parseArgs } from "node:util";
import { FinanceError, FinanceWorkspace, openFinanceSession, parseCsvStatement, parseOfxStatement } from "@orvlet/shared/finance";

const USAGE = `Usage:
  orvlet finance connect <label>
  orvlet finance list [--json]
  orvlet finance import <connection> <file.csv|file.ofx|file.qfx> --account <id> [--currency <ISO>]
      [--statement-date <YYYY-MM-DD>] [--date-format iso|mdy|dmy] [--closing-balance <amount>]
      [--category <text>=<category>]...
  orvlet finance report spending|subscriptions|upcoming|goals [--connection <id>] [--temporary]
      [--from <date>] [--to <date>] [--horizon <days>] [--json]
  orvlet finance goal <connection> --name <name> --account <id> --currency <ISO> --target <amount>
  orvlet finance act <connection> <kind>      Ask whether an action is admitted (read-only: never a write).
  orvlet finance disconnect <connection>      Delete the connection and everything derived from it.

Imports statement files you choose; nothing is fetched from a bank. Every figure keeps its statement
date and currency. A temporary report stores nothing. Data lives in ~/.orvlet/cli/finance.json.
`;

export interface FinanceCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
}

const MAX_FILE_BYTES = 10 * 1024 * 1024;

function parseFinanceArgs(args: string[]) {
  const options = {
    json: { type: "boolean" },
    temporary: { type: "boolean" },
    connection: { type: "string" },
    account: { type: "string" },
    currency: { type: "string" },
    "statement-date": { type: "string" },
    "date-format": { type: "string" },
    "closing-balance": { type: "string" },
    category: { type: "string", multiple: true },
    from: { type: "string" },
    to: { type: "string" },
    horizon: { type: "string" },
    name: { type: "string" },
    target: { type: "string" },
  } as const;
  return parseArgs({ args, options, allowPositionals: true });
}

export async function runFinanceCommand(context: FinanceCommandContext): Promise<number> {
  const [action, ...rest] = context.argv;
  if (!action || action === "--help" || action === "-h") {
    context.stdout.write(USAGE);
    return action ? 0 : 1;
  }
  let parsed: ReturnType<typeof parseFinanceArgs>;
  try {
    parsed = parseFinanceArgs(rest);
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  const { values, positionals } = parsed;
  const home = context.env.HOME?.trim() || homedir();
  const filePath = join(home, ".orvlet", "cli", "finance.json");
  const rules = (values.category ?? []).map((entry) => {
    const [contains, category] = entry.split("=", 2);
    return { contains: contains ?? "", category: category ?? "" };
  });
  if (rules.some((r) => !r.contains || !r.category)) {
    context.stderr.write("--category must look like <text>=<category>.\n");
    return 1;
  }
  const out = (value: unknown, text: string) =>
    context.stdout.write(values.json ? `${JSON.stringify(value, null, 2)}\n` : `${text}\n`);
  try {
    const ws = await FinanceWorkspace.open({ filePath, categoryRules: rules });
    if (action === "connect") {
      const label = positionals[0];
      if (!label) throw new FinanceError("invalid_input", "connect needs a label.");
      const c = await ws.connect(label);
      out(c, `Connected ${c.id} (${c.label}, read-only).`);
      return 0;
    }
    if (action === "list") {
      const connections = ws.connections();
      const imports = ws.imports();
      out(
        { connections, imports },
        connections.length === 0
          ? "No finance connections."
          : connections
              .map((c) => {
                const mine = imports.filter((i) => i.connectionId === c.id);
                return `${c.id}  ${c.label}  read-only  ${mine.length} statement(s)${mine.map((i) => `\n  ${i.accountId} ${i.currency} statement ${i.statementDate}: ${i.addedCount} added, ${i.duplicateCount} duplicate`).join("")}`;
              })
              .join("\n"),
      );
      return 0;
    }
    if (action === "import") {
      const [connection, file] = positionals;
      if (!connection || !file || !values.account) throw new FinanceError("invalid_input", "import needs <connection> <file> --account.");
      const info = await stat(file);
      if (!info.isFile() || info.size > MAX_FILE_BYTES) {
        throw new FinanceError("invalid_input", "The statement must be a regular file of at most 10 MiB.");
      }
      const text = await readFile(file, "utf8");
      const ext = extname(file).toLowerCase();
      const statement =
        ext === ".ofx" || ext === ".qfx"
          ? parseOfxStatement(text, { accountId: values.account })
          : parseCsvStatement(text, {
              accountId: values.account,
              ...(values.currency ? { currency: values.currency } : {}),
              ...(values["statement-date"] ? { statementDate: values["statement-date"] } : {}),
              ...(values["date-format"] ? { dateFormat: values["date-format"] as "iso" | "mdy" | "dmy" } : {}),
              ...(values["closing-balance"] ? { closingBalance: values["closing-balance"] } : {}),
            });
      const record = await ws.importStatement(connection, statement, file.split("/").at(-1) ?? file);
      out(
        record,
        `Imported ${record.accountId} ${record.currency} statement ${record.statementDate} (${record.statementDateSource}): ${record.addedCount} added, ${record.duplicateCount} already known.`,
      );
      return 0;
    }
    if (action === "report") {
      const kind = positionals[0];
      const session = openFinanceSession(ws, {
        temporary: values.temporary === true,
        ...(values.connection ? { connectionIds: [values.connection] } : {}),
      });
      const range = { ...(values.from ? { from: values.from } : {}), ...(values.to ? { to: values.to } : {}) };
      const result =
        kind === "spending"
          ? await session.spending(range)
          : kind === "subscriptions"
            ? await session.subscriptions()
            : kind === "upcoming"
              ? await session.upcoming(values.horizon ? Number(values.horizon) : 35)
              : kind === "goals"
                ? await session.goals()
                : undefined;
      if (!result) throw new FinanceError("invalid_input", "report needs spending, subscriptions, upcoming or goals.");
      session.close();
      out(
        { ...result.report, temporary: values.temporary === true },
        `${result.text || "No data."}${values.temporary ? "\n(Temporary report: nothing was stored.)" : ""}`,
      );
      return 0;
    }
    if (action === "goal") {
      const [connection] = positionals;
      if (!connection || !values.name || !values.account || !values.currency || !values.target) {
        throw new FinanceError("invalid_input", "goal needs <connection> --name --account --currency --target.");
      }
      const g = await ws.setGoal({
        connectionId: connection,
        name: values.name,
        accountId: values.account,
        currency: values.currency,
        target: values.target,
      });
      out(g, `Goal ${g.name} saved (${g.id}).`);
      return 0;
    }
    if (action === "act") {
      const [connection, kind] = positionals;
      if (!connection || !kind) throw new FinanceError("invalid_input", "act needs <connection> <kind>.");
      const decision = ws.admitAction(connection, { kind });
      out(decision, `${decision.admitted ? "Admitted" : "Refused"}: ${decision.reason}`);
      return decision.admitted ? 0 : 3;
    }
    if (action === "disconnect") {
      const [connection] = positionals;
      if (!connection) throw new FinanceError("invalid_input", "disconnect needs a connection id.");
      const removed = await ws.disconnect(connection);
      out(
        removed,
        `Disconnected. Removed ${removed.transactions} transaction(s), ${removed.imports} statement(s), ${removed.goals} goal(s) and ${removed.reports} stored report(s).`,
      );
      return 0;
    }
    context.stderr.write(`Unknown finance command "${action}".\n${USAGE}`);
    return 1;
  } catch (error) {
    if (error instanceof FinanceError) {
      context.stderr.write(`${error.message}\n`);
      return 1;
    }
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      context.stderr.write(`File not found: ${(error as NodeJS.ErrnoException).path ?? ""}\n`);
      return 1;
    }
    throw error;
  }
}
