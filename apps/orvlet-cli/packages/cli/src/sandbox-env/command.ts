// `orvlet sandbox env …` (specs/portable-sandbox-environments.md): argument parsing and output.
// The implementation is `@orvlet/adapters/sandbox-env`; owner tasks are read from the Local Host's
// agent session store through bootstrap's public `readOrvletSession`.
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import {
  SANDBOX_ENV_MAX_TREE_BYTES,
  SandboxEnvApprovalRequired,
  approveEnvironment,
  approveSnapshot,
  bundleDigest,
  createEnvironment,
  describeLingering,
  destroyEnvironment,
  envFolder,
  readApprovedManifest,
  readJournal,
  readOwnedMarker,
  readOwner,
  readSnapshots,
  reconcileEffect,
  rehydrateEnvironment,
  runInEnvironment,
  sandboxEnvPaths,
  snapshotEnvironment,
  taskFromSession,
  uncertainEffects,
  updateEnvironment,
  type SandboxEnvContext,
  type SandboxEnvSessionFacts,
  type SandboxEnvTaskResolver,
} from "@orvlet/adapters/sandbox-env";
import { loadBootstrapModule } from "../bootstrap-loader.js";

export const SANDBOX_ENV_USAGE = `Usage: orvlet sandbox env <command> [options] [--json]

  approve <manifest.json> --task <id> [--workspace <identity>] [--approve <digest>]
                        Approve for the task's agent without creating it (SandboxEnv tool)
  create <manifest.json> --task <id> [--workspace <identity>] [--approve <digest>]
  update <manifest.json> --task <id> [--workspace <identity>] --lease <id> [--approve <digest>]
  run <name> --lease <id> -- <executable> [args...]
  snapshot <name> --lease <id>
  approve-snapshot <name> <snapshot-id> [--digest <digest>]
  destroy <name> --lease <id>
  rehydrate <name> --task <id> [--workspace <identity>]
  reconcile <name> --task <id> [--workspace <identity>] --effect <id> --outcome applied|not-applied
  status <name>
  list
  pin <path>            SHA-256 tree digest of a bundle folder or file

--task names a task of this Local Host (its full id, as /tasks shows it); unknown, subagent and
archived tasks are refused. Without --approve/--digest a change prints the digest to approve and
exits 2. Nothing runs on a hosted service; instances are folders under ~/.orvlet/workspace confined
by the command sandbox.
`;

export interface SandboxEnvCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: () => string;
  /** Reads a task of the Local Host's session store (tests); bootstrap's `readOrvletSession` by default. */
  readTask?: (taskId: string) => Promise<SandboxEnvSessionFacts | null | undefined>;
}

function taskResolver(context: SandboxEnvCommandContext): SandboxEnvTaskResolver {
  const read = context.readTask ?? (async (taskId: string) => await (await loadBootstrapModule()).readOrvletSession({ env: context.env, sessionId: taskId }));
  return async (taskId) => {
    let session: SandboxEnvSessionFacts | null | undefined;
    try {
      session = await read(taskId);
    } catch (error) {
      throw new Error(`Could not read the Local Host's tasks (${error instanceof Error ? error.message : String(error)}). Nothing was changed.`, { cause: error });
    }
    return taskFromSession(taskId, session);
  };
}

const VALUE_FLAGS = new Set(["--task", "--workspace", "--approve", "--lease", "--digest", "--effect", "--outcome"]);

interface Parsed {
  positional: string[];
  flags: Map<string, string>;
  json: boolean;
  command: string[];
}

function parse(argv: readonly string[]): Parsed {
  const parsed: Parsed = { positional: [], flags: new Map(), json: false, command: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--") {
      parsed.command = argv.slice(index + 1);
      break;
    }
    if (arg === "--json") parsed.json = true;
    else if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const flag = equals < 0 ? arg : arg.slice(0, equals);
      if (!VALUE_FLAGS.has(flag)) throw new Error(`Unknown option: ${arg}`);
      const value = equals < 0 ? argv[++index] : arg.slice(equals + 1);
      if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value.`);
      parsed.flags.set(flag, value);
    } else parsed.positional.push(arg);
  }
  return parsed;
}

function need(parsed: Parsed, flag: string): string {
  const value = parsed.flags.get(flag);
  if (!value) throw new Error(`${flag} is required.`);
  return value;
}

function positional(parsed: Parsed, index: number, label: string): string {
  const value = parsed.positional[index];
  if (!value) throw new Error(`${label} is required.`);
  return value;
}

function ownerRequest(parsed: Parsed): { taskId: string; workspaceIdentity?: string } {
  const workspace = parsed.flags.get("--workspace");
  return { taskId: need(parsed, "--task"), ...(workspace ? { workspaceIdentity: workspace } : {}) };
}

export async function runSandboxEnvCommand(context: SandboxEnvCommandContext): Promise<number> {
  const [sub, ...rest] = context.argv;
  if (!sub || sub === "--help" || sub === "-h") {
    context.stdout.write(SANDBOX_ENV_USAGE);
    return sub ? 0 : 1;
  }
  const sandboxContext: SandboxEnvContext = {
    env: context.env,
    paths: sandboxEnvPaths(context.env),
    uid: typeof process.getuid === "function" ? process.getuid() : null,
    now: () => new Date(),
    tasks: taskResolver(context),
  };
  let parsed: Parsed | undefined;
  const print = (value: Record<string, unknown>, text: string) => {
    context.stdout.write(parsed?.json ? `${JSON.stringify(value)}\n` : `${text}\n`);
  };
  try {
    parsed = parse(rest);
    switch (sub) {
      case "approve": {
        const result = await approveEnvironment(sandboxContext, resolve(context.cwd(), positional(parsed, 0, "The manifest path")), {
          ...ownerRequest(parsed),
          ...(parsed.flags.has("--approve") ? { approve: parsed.flags.get("--approve")! } : {}),
        });
        print({ ...result }, `Approved environment ${result.name} for task ${result.owner.owner.taskId}; its agent creates it on first use.`);
        return 0;
      }
      case "create": {
        const result = await createEnvironment(sandboxContext, resolve(context.cwd(), positional(parsed, 0, "The manifest path")), {
          ...ownerRequest(parsed),
          ...(parsed.flags.has("--approve") ? { approve: parsed.flags.get("--approve")! } : {}),
        });
        print({ ...result }, `${result.warm ? "Reused warm" : "Created"} environment ${result.name}: instance ${result.owner.lease.instanceId}, lease ${result.owner.lease.id} (epoch ${result.owner.lease.epoch}).`);
        return 0;
      }
      case "update": {
        const result = await updateEnvironment(sandboxContext, resolve(context.cwd(), positional(parsed, 0, "The manifest path")), {
          ...ownerRequest(parsed),
          lease: need(parsed, "--lease"),
          ...(parsed.flags.has("--approve") ? { approve: parsed.flags.get("--approve")! } : {}),
        });
        print({ ...result }, `Updated. Setup changed: ${result.setupChanged ? "yes" : "no"}. Cleared caches: ${result.clearedCaches.join(", ") || "none"}.`);
        return 0;
      }
      case "run": {
        if (parsed.command.length === 0 || !parsed.command[0]) throw new Error("An executable is required after --.");
        const outcome = await runInEnvironment(sandboxContext, positional(parsed, 0, "The environment name"), need(parsed, "--lease"), parsed.command, context);
        for (const host of outcome.refusedHosts) context.stderr.write(`orvlet sandbox env: network access to ${host} was refused.\n`);
        if (outcome.timedOut) context.stderr.write("orvlet sandbox env: the command reached its time limit and was stopped.\n");
        if (outcome.droppedBytes > 0) context.stderr.write(`orvlet sandbox env: ${outcome.droppedBytes} bytes of output past the limit were dropped.\n`);
        if (outcome.stoppedProcesses > 0) {
          context.stderr.write(`orvlet sandbox env: stopped ${outcome.stoppedProcesses} process(es) the command left running.\n`);
        }
        if (outcome.lingering.length > 0) {
          context.stderr.write(`orvlet sandbox env: processes are still running or using the instance: ${describeLingering(outcome.lingering)}. Effect ${outcome.effectId} is uncertain until reconciled.\n`);
          return outcome.exitCode === 0 ? 1 : outcome.exitCode;
        }
        return outcome.exitCode;
      }
      case "snapshot": {
        const record = await snapshotEnvironment(sandboxContext, positional(parsed, 0, "The environment name"), need(parsed, "--lease"));
        print({ id: record.id, digest: record.digest, files: record.files.length }, `Snapshot ${record.id}: ${record.files.length} files, digest ${record.digest}. Approve it with approve-snapshot.`);
        return 0;
      }
      case "approve-snapshot": {
        const record = await approveSnapshot(sandboxContext, positional(parsed, 0, "The environment name"), positional(parsed, 1, "The snapshot id"), parsed.flags.get("--digest"));
        print({ id: record.id, digest: record.digest, approvedAt: record.approvedAt }, `Approved snapshot ${record.id}.`);
        return 0;
      }
      case "destroy": {
        const result = await destroyEnvironment(sandboxContext, positional(parsed, 0, "The environment name"), need(parsed, "--lease"));
        print({ ...result }, result.removed ? `Removed ${result.instancePath}.` : `The instance folder was already gone; recorded as destroyed.`);
        return 0;
      }
      case "rehydrate": {
        const result = await rehydrateEnvironment(sandboxContext, positional(parsed, 0, "The environment name"), ownerRequest(parsed));
        const uncertain = result.uncertain.map((effect) => `${effect.effectId} (${effect.argv.join(" ")})`).join(", ");
        print({ ...result }, `Rehydrated into ${result.owner.lease.instanceId}, lease ${result.owner.lease.id} (epoch ${result.owner.lease.epoch}), snapshot ${result.snapshotId}, output digest ${result.outputDigest}.${uncertain ? ` Uncertain effects (not replayed): ${uncertain}.` : ""}`);
        return 0;
      }
      case "reconcile": {
        const outcome = need(parsed, "--outcome");
        if (outcome !== "applied" && outcome !== "not-applied") throw new Error("--outcome must be applied or not-applied.");
        const effectId = need(parsed, "--effect");
        await reconcileEffect(sandboxContext, positional(parsed, 0, "The environment name"), { ...ownerRequest(parsed), effectId, outcome });
        print({ effectId, outcome }, `Recorded ${effectId} as ${outcome}. Nothing was run.`);
        return 0;
      }
      case "status":
        return await status(sandboxContext, positional(parsed, 0, "The environment name"), print);
      case "list": {
        const names = (await readdir(sandboxContext.paths.stateRoot).catch(() => [] as string[])).sort();
        print({ environments: names }, names.join("\n") || "No sandbox environments.");
        return 0;
      }
      case "pin": {
        const digest = await bundleDigest(resolve(context.cwd(), positional(parsed, 0, "A path")), SANDBOX_ENV_MAX_TREE_BYTES);
        print({ sha256: digest }, digest);
        return 0;
      }
      default:
        throw new Error(`Unknown sandbox env command: ${sub}`);
    }
  } catch (error) {
    if (error instanceof SandboxEnvApprovalRequired) {
      if (parsed?.json) context.stdout.write(`${JSON.stringify({ approvalRequired: true, digest: error.digest })}\n`);
      context.stderr.write(`${error.message}\n`);
      return 2;
    }
    context.stderr.write(`orvlet sandbox env: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

async function status(context: SandboxEnvContext, name: string, print: (value: Record<string, unknown>, text: string) => void): Promise<number> {
  const owner = await readOwner(context, name);
  const approved = await readApprovedManifest(context, name);
  if (!owner || !approved) throw new Error(`No sandbox environment named "${name}".`);
  const folder = envFolder(context.paths, name);
  const instance = await readOwnedMarker(context.paths, name, owner.lease.instanceId);
  const snapshots = await readSnapshots(folder);
  const uncertain = uncertainEffects(await readJournal(folder));
  const manifest = approved.manifest;
  const value = {
    name,
    owner: owner.owner,
    lease: owner.lease,
    instanceState: owner.instanceState,
    instanceFolder: instance.state,
    manifestDigest: approved.digest,
    setupRevision: manifest.setupRevision,
    network: manifest.execution.network,
    allowedHosts: manifest.execution.allowedHosts,
    secrets: manifest.secrets.map((secret) => ({ name: secret.name, url: secret.url })),
    snapshots: snapshots.map((record) => ({ id: record.id, digest: record.digest, approved: record.approvedAt !== null })),
    uncertainEffects: uncertain,
    sessionState: { location: "Local Host", retainSnapshots: manifest.sessionState.retainSnapshots },
    inference: { provider: manifest.inference.provider, providedByEnvironment: false },
  };
  print(
    value,
    [
      `Environment ${name}: task ${owner.owner.taskId}${owner.owner.workspaceIdentity ? ` (${owner.owner.workspaceIdentity})` : ""}`,
      `Lease ${owner.lease.id} epoch ${owner.lease.epoch}, instance ${owner.lease.instanceId}: ${owner.instanceState} (folder ${instance.state})`,
      `Execution: setup ${manifest.setupRevision}, network ${manifest.execution.network}${manifest.execution.allowedHosts.length ? ` (${manifest.execution.allowedHosts.join(", ")})` : ""}, secrets ${manifest.secrets.map((secret) => secret.name).join(", ") || "none"}`,
      `Session state: Local Host, ${snapshots.length} snapshots (${snapshots.filter((record) => record.approvedAt).length} approved), keeps ${manifest.sessionState.retainSnapshots}`,
      `Model inference: not provided by this environment${manifest.inference.provider ? ` (declared provider: ${manifest.inference.provider})` : ""}`,
      `Uncertain effects: ${uncertain.map((effect) => effect.effectId).join(", ") || "none"}`,
    ].join("\n"),
  );
  return 0;
}
