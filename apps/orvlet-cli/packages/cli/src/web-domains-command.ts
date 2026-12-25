// `orvlet web-domains` (specs/web-domain-policy.md): view and edit the global and project web
// domain allow and block lists, and check a URL against them. No agent runtime, storage or network.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import {
  evaluateWebDomainPolicy,
  normalizeWebDomainPattern,
  parseWebDomainPolicyText,
  serializeWebDomainPolicy,
  type WebDomainPolicyLists,
} from "@orvlet/shared/web-domain-policy";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import { globalWebDomainPolicyPath, loadWebDomainPolicy, projectWebDomainPolicyPath } from "@orvlet/core";

const USAGE = `Usage:
  orvlet web-domains list [--json] [--cwd <dir>]
  orvlet web-domains allow <pattern>... [--project] [--cwd <dir>]
  orvlet web-domains block <pattern>... [--project] [--cwd <dir>]
  orvlet web-domains remove <pattern>... [--project] [--cwd <dir>]
  orvlet web-domains check <url> [--cwd <dir>]
  orvlet web-domains seen-urls on|off|default [--project] [--cwd <dir>]

Limits which domains WebFetch and Browser Use may open and which domains WebSearch may return.
Block wins; every allow list that is set must admit a host. Without --project the global list
(~/.orvlet/cli/web-domains.json) is edited; with it, <cwd>/.orvlet/web-domains.json.
seen-urls sets Fetch only seen URLs: WebFetch opens only addresses already seen in the task. The
default is on for unattended runs only; "off" in the global file turns that default off, and a
project file can only turn it on.
`;

export interface WebDomainsCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
}

type ReadResult = { ok: true; lists: WebDomainPolicyLists; exists: boolean } | { ok: false; error: string };

async function readLists(path: string): Promise<ReadResult> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { ok: true, exists: false, lists: { allowedDomains: [], blockedDomains: [] } };
    }
    return { ok: false, error: `${path} could not be read: ${error instanceof Error ? error.message : String(error)}` };
  }
  const parsed = parseWebDomainPolicyText(text);
  return parsed.ok
    ? { ok: true, exists: true, lists: parsed.lists }
    : { ok: false, error: `${path} is invalid: ${parsed.error}. Orvlet did not change it.` };
}

function homeOf(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || homedir();
}

export async function runWebDomainsCommand(context: WebDomainsCommandContext): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...context.argv],
      allowPositionals: true,
      options: {
        project: { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 1;
  }
  const { values, positionals } = parsed;
  const [action, ...rest] = positionals as string[];
  if (values.help || !action) {
    (values.help ? context.stdout : context.stderr).write(USAGE);
    return values.help ? 0 : 1;
  }
  const home = homeOf(context.env);
  const globalPath = globalWebDomainPolicyPath(home);
  const projectPath = projectWebDomainPolicyPath(context.cwd);

  if (action === "list") {
    const [global, project] = await Promise.all([readLists(globalPath), readLists(projectPath)]);
    if (values.json) {
      context.stdout.write(
        `${JSON.stringify(
          {
            global: { file: globalPath, ...(global.ok ? global.lists : { error: global.error }) },
            project: { file: projectPath, ...(project.ok ? project.lists : { error: project.error }) },
          },
          null,
          2,
        )}\n`,
      );
      return global.ok && project.ok ? 0 : 1;
    }
    let failed = false;
    for (const [label, path, read] of [
      ["Global", globalPath, global],
      ["Project", projectPath, project],
    ] as const) {
      context.stdout.write(`${label}: ${path}\n`);
      if (!read.ok) {
        context.stdout.write(`  ${read.error}\n`);
        failed = true;
        continue;
      }
      if (!read.exists) {
        context.stdout.write("  (no file)\n");
        continue;
      }
      context.stdout.write(`  allowedDomains: ${read.lists.allowedDomains.join(", ") || "(none)"}\n`);
      context.stdout.write(`  blockedDomains: ${read.lists.blockedDomains.join(", ") || "(none)"}\n`);
      const seen = read.lists.fetchOnlySeenUrls;
      context.stdout.write(
        `  fetchOnlySeenUrls: ${seen === undefined ? "default (on for unattended runs)" : seen ? "on" : "off"}\n`,
      );
    }
    return failed ? 1 : 0;
  }

  if (action === "check") {
    if (rest.length !== 1) {
      context.stderr.write(USAGE);
      return 1;
    }
    const policy = await loadWebDomainPolicy({ projectFolder: context.cwd, home });
    const decision = evaluateWebDomainPolicy(policy, rest[0]!);
    if (decision.allowed) {
      context.stdout.write("allowed\n");
      return 0;
    }
    context.stdout.write(`${decision.message}\n`);
    return 1;
  }

  if (action === "seen-urls") {
    const value = rest[0];
    if (rest.length !== 1 || (value !== "on" && value !== "off" && value !== "default")) {
      context.stderr.write(USAGE);
      return 1;
    }
    if (values.project && value === "off") {
      context.stderr.write("A project file can only turn Fetch only seen URLs on; use the global file to turn it off.\n");
      return 1;
    }
    const path = values.project ? projectPath : globalPath;
    const failure = await withFileLock(path, async () => {
      const current = await readLists(path);
      if (!current.ok) return current.error;
      const { fetchOnlySeenUrls: _previous, ...lists } = current.lists;
      await atomicWritePrivateTextFile(
        path,
        serializeWebDomainPolicy(value === "default" ? lists : { ...lists, fetchOnlySeenUrls: value === "on" }),
      );
      return null;
    });
    if (failure) {
      context.stderr.write(`${failure}\n`);
      return 1;
    }
    context.stdout.write(`Fetch only seen URLs: ${value} in ${values.project ? "the project" : "the global"} file (${path})\n`);
    return 0;
  }

  if (action !== "allow" && action !== "block" && action !== "remove") {
    context.stderr.write(`Unknown action: ${action}\n${USAGE}`);
    return 1;
  }
  if (rest.length === 0) {
    context.stderr.write(`${action} needs at least one domain pattern.\n`);
    return 1;
  }
  const patterns: string[] = [];
  for (const raw of rest) {
    const normalized = normalizeWebDomainPattern(raw);
    if (!normalized.ok) {
      context.stderr.write(`${normalized.error}\n`);
      return 1;
    }
    patterns.push(normalized.pattern);
  }
  const path = values.project ? projectPath : globalPath;
  const failure = await withFileLock(path, async () => {
    const current = await readLists(path);
    if (!current.ok) return current.error;
    const next: WebDomainPolicyLists = {
      allowedDomains: [...current.lists.allowedDomains],
      blockedDomains: [...current.lists.blockedDomains],
      // Editing a list keeps the file's Fetch only seen URLs setting.
      ...(current.lists.fetchOnlySeenUrls === undefined ? {} : { fetchOnlySeenUrls: current.lists.fetchOnlySeenUrls }),
    };
    for (const pattern of patterns) {
      if (action === "remove") {
        next.allowedDomains = next.allowedDomains.filter((item) => item !== pattern);
        next.blockedDomains = next.blockedDomains.filter((item) => item !== pattern);
        continue;
      }
      const list = action === "allow" ? next.allowedDomains : next.blockedDomains;
      if (!list.includes(pattern)) list.push(pattern);
    }
    await atomicWritePrivateTextFile(path, serializeWebDomainPolicy(next));
    return null;
  });
  if (failure) {
    context.stderr.write(`${failure}\n`);
    return 1;
  }
  const verb = action === "allow" ? "Allowed" : action === "block" ? "Blocked" : "Removed";
  context.stdout.write(`${verb} in ${values.project ? "the project" : "the global"} list (${path}): ${patterns.join(", ")}\n`);
  return 0;
}
