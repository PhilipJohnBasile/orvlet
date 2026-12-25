// `orvlet audit list [--limit N] [--json]` and `orvlet audit verify [--public-key <base64>]`
// (specs/audit-log.md): this machine's tamper-evident audit log of tool approvals and executions.
import { listLocalAuditLog, verifyLocalAuditLog, verifyTaskBundleReceiptFile } from "@orvlet/bootstrap";

const USAGE = `Usage:
  orvlet audit list [--limit <n>] [--json]
      Show the newest audit entries of this machine (tool approvals and executions).
  orvlet audit verify --bundle <path> --public-key <base64 SPKI>
      Verify a signed task export offline against your pinned machine key.
  orvlet audit verify [--public-key <base64 SPKI>]...
      Check the hash chain. With the public key from Settings > Audit log, every entry must also be
      signed with it. After a key rotation, give the retired keys first, then the active one. Exit 0: verified with the key; 2: does not verify; 3: the chain is intact but,
      without --public-key, signatures were not checked. Removed newest entries are detected only by
      Settings > Audit log > Verify, which compares with the Orvlet host's record.
`;

export interface AuditCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
}

function options(argv: readonly string[], name: string): Array<string | undefined> {
  const values: Array<string | undefined> = [];
  argv.forEach((arg, index) => {
    if (arg === name) values.push(argv[index + 1]);
    else if (arg.startsWith(`${name}=`)) values.push(arg.slice(name.length + 1));
  });
  return values;
}

function option(argv: readonly string[], name: string): string | undefined {
  const index = argv.findIndex((arg) => arg === name || arg.startsWith(`${name}=`));
  if (index < 0) return undefined;
  const arg = argv[index]!;
  return arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : argv[index + 1];
}

export async function runAuditCommand(context: AuditCommandContext): Promise<number> {
  const [action, ...rest] = context.argv;
  if (!action || action === "--help" || action === "-h") {
    context.stdout.write(USAGE);
    return action ? 0 : 1;
  }
  const base = { workingDirectory: context.cwd, env: context.env };
  if (action === "list") {
    const limitText = option(rest, "--limit");
    const limit = limitText === undefined ? 50 : Number(limitText);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1_000) {
      context.stderr.write("--limit must be a whole number from 1 to 1000.\n");
      return 1;
    }
    const entries = await listLocalAuditLog({ ...base, query: { limit } });
    if (rest.includes("--json")) {
      context.stdout.write(`${JSON.stringify(entries, null, 2)}\n`);
      return 0;
    }
    if (entries.length === 0) {
      context.stdout.write("The audit log is empty.\n");
      return 0;
    }
    for (const entry of entries) {
      context.stdout.write(
        `${String(entry.seq).padStart(6)}  ${new Date(entry.time).toISOString()}  ${entry.kind.padEnd(9)}  ${entry.outcome.padEnd(9)}  ${entry.toolName}  ${entry.workspaceIdentity ?? ""}${entry.signature ? "  signed" : ""}\n`,
      );
    }
    return 0;
  }
  if (action === "verify") {
    // `--public-key` may be repeated, oldest key first (retired keys, then the active one).
    const keyTexts = options(rest, "--public-key");
    const publicKeyDers: Uint8Array[] = [];
    for (const keyText of keyTexts) {
      const der = Buffer.from(keyText ?? "", "base64");
      if (der.length < 32) {
        context.stderr.write("--public-key must be the base64 public key from Settings > Audit log.\n");
        return 1;
      }
      publicKeyDers.push(der);
    }
    const publicKeyDer = publicKeyDers.at(-1);
    const bundlePath = option(rest, "--bundle");
    if (bundlePath !== undefined) {
      if (!bundlePath || bundlePath.startsWith("--")) {
        context.stderr.write("--bundle requires the path of the task bundle.\n");
        return 1;
      }
      const result = await verifyTaskBundleReceiptFile({ bundlePath, ...(publicKeyDer ? { publicKeyDer } : {}) });
      context.stdout.write(result.ok
        ? `The task bundle verifies with pinned key ${result.keyId}: ${result.excerptEntries} audit entries.\n`
        : `The task bundle does not verify: ${result.problem}\n`);
      return result.ok ? 0 : 2;
    }
    let result;
    try {
      result = await verifyLocalAuditLog({ ...base, publicKeyDers });
    } catch (error) {
      context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
    if (!result.ok) {
      context.stdout.write(`The audit log does not verify at entry ${result.firstInvalidSeq}: ${result.problem}\n`);
      // Every later problem too: one unsigned entry must not hide a change further on.
      const later = (result.problems ?? []).slice(1);
      for (const item of later) context.stdout.write(`  Entry ${item.seq}: ${item.problem}\n`);
      const unlisted = (result.problemCount ?? 0) - (result.problems?.length ?? 0);
      if (unlisted > 0) context.stdout.write(`  ...and ${unlisted} more problems.\n`);
      return 2;
    }
    if (!publicKeyDer) {
      // Without a trusted key anyone who can write the database could have recomputed the chain.
      context.stdout.write(
        `The hash chain is intact (${result.checked} entries), but signatures were not checked: pass --public-key from Settings > Audit log to verify the log.\n`,
      );
      return 3;
    }
    context.stdout.write(
      publicKeyDers.length > 1
        ? `The audit log verifies: ${result.checked} entries, all signed with the ${publicKeyDers.length} given keys in order (newest ${result.keyId}).\n`
        : `The audit log verifies: ${result.checked} entries, all signed with key ${result.keyId}.\n`,
    );
    context.stdout.write(
      "Removed newest entries are detected only by Settings > Audit log > Verify, which compares with the Orvlet host's record.\n",
    );
    return 0;
  }
  context.stderr.write(`Unknown audit command: ${action}\n${USAGE}`);
  return 1;
}
