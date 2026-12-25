// `orvlet ledger` (specs/work-ledger.md, ledger row 2901): the acceptance-tracked work queue an
// agent team uses — add requirements, claim the easiest unclaimed row, work it, and file a verdict
// with evidence. Filing is the coordinator: Have is accepted only with a named real run and its
// receipt, Partial only with what remains, and a stale claim or hold is refused with one sentence.
// Local files only; nothing is published and no verdict is invented.
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  WORK_LEDGER_LIMITS,
  WORK_LEDGER_REAL_RUN_KINDS,
  WORK_LEDGER_SIZES,
  claimableWorkLedgerRows,
  staleWorkLedgerClaims,
  workLedgerSnapshot,
  workLedgerVerdictProblem,
  type WorkLedgerRow,
  type WorkLedgerSize,
  type WorkLedgerSnapshot,
  type WorkLedgerState,
  type WorkLedgerVerdict,
  type WorkLedgerVerdictKind,
} from "@orvlet/shared/work-ledger";
import {
  commitWorkLedgerEvents,
  readWorkLedger,
  workLedgerDir,
  workLedgerWorkspaceKey,
  type WorkLedgerEventInput,
} from "@orvlet/shared/work-ledger-node";

const USAGE = `Usage:
  orvlet ledger add <requirement> --i <number> [--size S|M|L] [--notes <text>]
  orvlet ledger list [--json]                 Rows, the queue order and the next row
  orvlet ledger next [--agent <name>] [--json]
                                              Claim the easiest unclaimed row and print its token
  orvlet ledger claim <number> [--agent <name>] [--json]
  orvlet ledger release <number> --token <token> [--agent <name>]
  orvlet ledger hold <number> --reason <text> Park a row; it leaves the claimable queue
  orvlet ledger unhold <number>
  orvlet ledger file <number> --verdict HAVE|PARTIAL --evidence <text> --token <token>
        [--real-run app|model|engine|github|cli:<receipt>] [--notes <text>] [--agent <name>] [--json]
                                              File the verdict; Have needs a named real run
  orvlet ledger show <number> [--json]
  orvlet ledger stale [--json]                Claims older than 2 hours

Options: --data-root <dir> (the app's data folder), --workspace <path> (the project ledger to use,
default: the current folder). Tokens come from next/claim; the coordinator may file without one.

Exit codes: 0 accepted, 1 refused or nothing to claim, 2 usage.`;

const EXIT_REFUSED = 1;
const EXIT_USAGE = 2;

export interface LedgerCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
  version: string;
  now?: () => number;
}

/** `$ORVLET_DATA_BASE_DIR` (or home) plus `.orvlet`, the folder the desktop's Local Host uses. */
export function ledgerDataRoot(env: NodeJS.ProcessEnv, explicit?: string): string {
  if (explicit) return isAbsolute(explicit) ? explicit : resolve(explicit);
  return join(env.ORVLET_DATA_BASE_DIR?.trim() || homedir(), ".orvlet");
}

function statusLine(row: WorkLedgerRow): string {
  const claim = row.claim ? ` · claimed by ${row.claim.by}` : "";
  const hold = row.hold ? ` · HOLD: ${row.hold.reason}` : "";
  return `${String(row.i).padStart(4)}  ${row.status.padEnd(7)} ${row.size}  ${row.requirement}${claim}${hold}`;
}

function printLedger(state: WorkLedgerState, snapshot: WorkLedgerSnapshot, stdout: NodeJS.WritableStream): void {
  stdout.write(
    `Work ledger: ${snapshot.summary.Missing} Missing · ${snapshot.summary.Partial} Partial · ${snapshot.summary.Have} Have\n`,
  );
  for (const row of state.rows) stdout.write(`${statusLine(row)}\n`);
  if (snapshot.next) stdout.write(`Next easiest: ${snapshot.next.i} (${snapshot.next.size}) ${snapshot.next.requirement}\n`);
  else stdout.write("Nothing is claimable right now.\n");
  if (snapshot.holds.length > 0) stdout.write(`On hold: ${snapshot.holds.map((hold) => `${hold.i} (${hold.reason})`).join(", ")}\n`);
  if (snapshot.staleClaims.length > 0) {
    stdout.write(
      `Stale claims: ${snapshot.staleClaims.map((claim) => `${claim.i} by ${claim.by} for ${Math.round(claim.ageMs / 60_000)} min`).join(", ")}\n`,
    );
  }
}

function printRow(row: WorkLedgerRow, stdout: NodeJS.WritableStream): void {
  stdout.write(`${statusLine(row)}\n`);
  if (row.notes) stdout.write(`Notes: ${row.notes}\n`);
  if (row.verdict) {
    stdout.write(`Verdict ${row.verdict.verdict} by ${row.verdict.by}: ${row.verdict.evidence}\n`);
    if (row.verdict.notes) stdout.write(`Remaining: ${row.verdict.notes}\n`);
    if (row.verdict.realRun) stdout.write(`Real run: ${row.verdict.realRun.kind} at ${row.verdict.realRun.receipt}\n`);
  }
}

function refusal(stdout: NodeJS.WritableStream, message: string): number {
  stdout.write(`Refused: ${message}\n`);
  return EXIT_REFUSED;
}

function actorFor(name: string): { name: string } {
  return { name: name.slice(0, WORK_LEDGER_LIMITS.name) };
}

function agentName(values: { agent?: string }, env: NodeJS.ProcessEnv): string {
  return (values.agent ?? env.ORVLET_AGENT_LABEL?.trim() ?? env.USER?.trim() ?? "agent").slice(0, WORK_LEDGER_LIMITS.name);
}

function parseRealRun(value: string | undefined): WorkLedgerVerdict["realRun"] | { invalid: string } {
  if (value === undefined) return undefined;
  const split = value.indexOf(":");
  if (split < 0) return { invalid: "--real-run takes <kind>:<receipt>, for example app:docs/receipts/row1/receipt.json." };
  const kind = value.slice(0, split).trim();
  const receipt = value.slice(split + 1).trim();
  if (!(WORK_LEDGER_REAL_RUN_KINDS as readonly string[]).includes(kind)) {
    return { invalid: `The real run's kind must be one of ${WORK_LEDGER_REAL_RUN_KINDS.join(", ")}.` };
  }
  if (!receipt) return { invalid: "The real run needs its receipt path." };
  return { kind: kind as (typeof WORK_LEDGER_REAL_RUN_KINDS)[number], receipt: receipt.slice(0, WORK_LEDGER_LIMITS.receipt) };
}

export async function runLedgerCommand(context: LedgerCommandContext): Promise<number> {
  const now = context.now ?? Date.now;
  const command = context.argv[0];
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    context.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const commands = ["add", "list", "next", "claim", "release", "hold", "unhold", "file", "show", "stale"];
  if (!commands.includes(command)) {
    context.stderr.write(`Unknown ledger command: ${command}\n\n${USAGE}\n`);
    return EXIT_USAGE;
  }
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: context.argv.slice(1),
      allowPositionals: true,
      strict: true,
      options: {
        i: { type: "string" },
        size: { type: "string", default: "S" },
        notes: { type: "string" },
        agent: { type: "string" },
        token: { type: "string" },
        reason: { type: "string" },
        verdict: { type: "string" },
        evidence: { type: "string" },
        "real-run": { type: "string" },
        "data-root": { type: "string" },
        workspace: { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
  } catch (cause) {
    context.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`);
    return EXIT_USAGE;
  }
  const values = parsed.values as {
    i?: string;
    size: string;
    notes?: string;
    agent?: string;
    token?: string;
    reason?: string;
    verdict?: string;
    evidence?: string;
    "real-run"?: string;
    "data-root"?: string;
    workspace?: string;
    json: boolean;
  };
  const dataRoot = ledgerDataRoot(context.env, values["data-root"]);
  const workspacePath = resolve(values.workspace ?? context.cwd);
  const dir = workLedgerDir(dataRoot, { workspacePath });
  const key = workLedgerWorkspaceKey({ workspacePath });
  const agent = agentName(values, context.env);
  const commit = async (inputs: WorkLedgerEventInput[]) => commitWorkLedgerEvents(dir, actorFor(agent), inputs, now, key);
  const load = async (): Promise<{ state: WorkLedgerState; snapshot: WorkLedgerSnapshot }> => {
    const state = await readWorkLedger(dir);
    return { state, snapshot: workLedgerSnapshot(state, now()) };
  };

  if (command === "list") {
    const { state, snapshot } = await load();
    if (values.json) context.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
    else printLedger(state, snapshot, context.stdout);
    return 0;
  }

  if (command === "stale") {
    const { state } = await load();
    const stale = staleWorkLedgerClaims(state, now());
    if (values.json) context.stdout.write(`${JSON.stringify(stale, null, 2)}\n`);
    else if (stale.length === 0) context.stdout.write("No claim is older than 2 hours.\n");
    else for (const claim of stale) context.stdout.write(`${claim.i} claimed by ${claim.by} for ${Math.round(claim.ageMs / 60_000)} min\n`);
    return 0;
  }

  if (command === "next") {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { state } = await load();
      const row = claimableWorkLedgerRows(state)[0];
      if (!row) {
        context.stdout.write("Nothing is claimable right now.\n");
        return EXIT_REFUSED;
      }
      const token = `tok_${randomUUID().replace(/-/gu, "").slice(0, 12)}`;
      const result = await commit([{ type: "row.claimed", i: row.i, expectedRevision: row.revision, by: agent, token }]);
      if (result.outcomes[0]?.applied) {
        const claimed = result.state.rows.find((candidate) => candidate.i === row.i)!;
        if (values.json) context.stdout.write(`${JSON.stringify({ row: claimed, token }, null, 2)}\n`);
        else {
          context.stdout.write(`Claimed ${row.i} (${row.size}, ${row.status}): ${row.requirement}\n`);
          context.stdout.write(`Token: ${token}\n`);
          context.stdout.write(`File it with: orvlet ledger file ${row.i} --verdict HAVE --evidence ... --real-run app:<receipt> --token ${token}\n`);
        }
        return 0;
      }
      // Another agent won the row between the read and the claim: take the next one.
    }
    context.stdout.write("Could not claim a row: the queue changed three times. Run next again.\n");
    return EXIT_REFUSED;
  }

  if (command === "claim" || command === "release" || command === "hold" || command === "unhold" || command === "show") {
    const i = Number(parsed.positionals[0]);
    if (!Number.isInteger(i) || i <= 0) {
      context.stderr.write(`Not a row number: ${JSON.stringify(parsed.positionals[0])}\n`);
      return EXIT_USAGE;
    }
    const { state } = await load();
    const row = state.rows.find((candidate) => candidate.i === i);
    if (!row) {
      context.stdout.write(`Refused: there is no row ${i}.\n`);
      return EXIT_REFUSED;
    }
    if (command === "show") {
      if (values.json) context.stdout.write(`${JSON.stringify(row, null, 2)}\n`);
      else printRow(row, context.stdout);
      return 0;
    }
    if (command === "claim") {
      const token = `tok_${randomUUID().replace(/-/gu, "").slice(0, 12)}`;
      const result = await commit([{ type: "row.claimed", i, expectedRevision: row.revision, by: agent, token }]);
      const outcome = result.outcomes[0]!;
      if (!outcome.applied) return refusal(context.stdout, ("message" in outcome ? outcome.message : undefined) ?? outcome.reason);
      if (values.json) context.stdout.write(`${JSON.stringify({ row: result.state.rows.find((candidate) => candidate.i === i), token }, null, 2)}\n`);
      else context.stdout.write(`Claimed ${i}. Token: ${token}\n`);
      return 0;
    }
    if (command === "release") {
      const result = await commit([{ type: "row.released", i, expectedRevision: row.revision, by: agent, ...(values.token ? { token: values.token } : {}) }]);
      const outcome = result.outcomes[0]!;
      if (!outcome.applied) return refusal(context.stdout, ("message" in outcome ? outcome.message : undefined) ?? outcome.reason);
      context.stdout.write(`Released ${i}.\n`);
      return 0;
    }
    if (command === "hold") {
      const reason = (values.reason ?? "").trim();
      if (!reason) {
        context.stderr.write("A hold needs --reason (why it is parked and what would unblock it).\n");
        return EXIT_USAGE;
      }
      const result = await commit([{ type: "row.held", i, expectedRevision: row.revision, reason }]);
      const outcome = result.outcomes[0]!;
      if (!outcome.applied) return refusal(context.stdout, ("message" in outcome ? outcome.message : undefined) ?? outcome.reason);
      context.stdout.write(`Held ${i}: ${reason}\n`);
      return 0;
    }
    // unhold
    const result = await commit([{ type: "row.unheld", i, expectedRevision: row.revision }]);
    const outcome = result.outcomes[0]!;
    if (!outcome.applied) return refusal(context.stdout, ("message" in outcome ? outcome.message : undefined) ?? outcome.reason);
    context.stdout.write(`Released the hold on ${i}.\n`);
    return 0;
  }

  if (command === "add") {
    const requirement = parsed.positionals.join(" ").trim();
    const i = Number(values.i);
    if (!requirement) {
      context.stderr.write("A row needs its requirement as an argument.\n");
      return EXIT_USAGE;
    }
    if (!Number.isInteger(i) || i <= 0) {
      context.stderr.write("A row needs --i <number>.\n");
      return EXIT_USAGE;
    }
    if (!(WORK_LEDGER_SIZES as readonly string[]).includes(values.size)) {
      context.stderr.write(`--size must be one of ${WORK_LEDGER_SIZES.join(", ")}.\n`);
      return EXIT_USAGE;
    }
    const result = await commit([
      {
        type: "row.added",
        row: { i, requirement, size: values.size as WorkLedgerSize, ...(values.notes ? { notes: values.notes } : {}) },
      },
    ]);
    const outcome = result.outcomes[0]!;
    if (!outcome.applied) return refusal(context.stdout, ("message" in outcome ? outcome.message : undefined) ?? outcome.reason);
    context.stdout.write(`Added ${i} (${values.size}): ${requirement}\n`);
    return 0;
  }

  // file
  const i = Number(parsed.positionals[0]);
  if (!Number.isInteger(i) || i <= 0) {
    context.stderr.write(`Not a row number: ${JSON.stringify(parsed.positionals[0])}\n`);
    return EXIT_USAGE;
  }
  if (values.verdict !== "HAVE" && values.verdict !== "PARTIAL") {
    context.stderr.write("--verdict must be HAVE or PARTIAL.\n");
    return EXIT_USAGE;
  }
  const realRun = parseRealRun(values["real-run"]);
  if (realRun && "invalid" in realRun) {
    context.stderr.write(`${realRun.invalid}\n`);
    return EXIT_USAGE;
  }
  const verdict: WorkLedgerVerdict = {
    verdict: values.verdict as WorkLedgerVerdictKind,
    evidence: (values.evidence ?? "").slice(0, WORK_LEDGER_LIMITS.evidence),
    ...(values.notes ? { notes: values.notes.slice(0, WORK_LEDGER_LIMITS.notes) } : {}),
    ...(realRun ? { realRun } : {}),
    by: agent,
    at: now(),
  };
  const problem = workLedgerVerdictProblem(verdict);
  if (problem) {
    context.stderr.write(`${problem}\n`);
    return EXIT_USAGE;
  }
  const { state } = await load();
  const row = state.rows.find((candidate) => candidate.i === i);
  if (!row) {
    context.stdout.write(`Refused: there is no row ${i}.\n`);
    return EXIT_REFUSED;
  }
  const result = await commit([
    { type: "row.verdict", i, expectedRevision: row.revision, ...(values.token ? { token: values.token } : {}), verdict },
  ]);
  const outcome = result.outcomes[0]!;
  if (!outcome.applied) return refusal(context.stdout, ("message" in outcome ? outcome.message : undefined) ?? outcome.reason);
  const filed = result.state.rows.find((candidate) => candidate.i === i)!;
  if (values.json) context.stdout.write(`${JSON.stringify(filed, null, 2)}\n`);
  else {
    context.stdout.write(`Filed ${filed.status} for ${i}: ${filed.requirement}\n`);
    if (filed.verdict?.realRun) context.stdout.write(`Real run: ${filed.verdict.realRun.kind} at ${filed.verdict.realRun.receipt}\n`);
  }
  return 0;
}
