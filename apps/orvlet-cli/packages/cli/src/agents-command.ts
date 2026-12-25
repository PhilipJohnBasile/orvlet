// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// `orvlet agents` (specs/shared-agent-bundles.md): signed, versioned agent definitions shared as files
// or through a shared catalog folder, installed with each user's own MCP credentials.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import type { RunContext } from "@orvlet/shared-types";
import type { RunDependencies } from "./cli-types.js";
import { domainIo, need, runDomain } from "./domain-workspace/command.js";
import { DomainError, writePrivateFile } from "./domain-workspace/store.js";
import { packBundle, type BundleManifest } from "./agent-bundles/bundle.js";
import {
  changeMembers,
  initCatalog,
  memberFromPublicKey,
  openPinnedCatalog,
  publishToCatalog,
  readCatalog,
  readFeedback,
  scanCatalog,
  setSuspension,
  suspensionOf,
  writeFeedback,
} from "./agent-bundles/catalog.js";
import { loadIdentity } from "./agent-bundles/identity.js";
import {
  bindCredentials,
  checkAgents,
  credentialStatus,
  findInstalled,
  installAgent,
  readInstalled,
  removeAgent,
  resolveInstallSource,
  updateAgents,
} from "./agent-bundles/install.js";

export const AGENTS_USAGE = `Usage:
  orvlet agents identity [--json]
  orvlet agents pack <name> --version X.Y.Z [--out file.orvletagent]
  orvlet agents catalog init <dir> [--title T]
  orvlet agents catalog add-member <dir> --public-key <base64> [--role publisher] [--label L]
  orvlet agents catalog remove-member <dir> <fingerprint>
  orvlet agents publish <dir> <bundle.orvletagent>
  orvlet agents suspend <dir> <name> [--version V] --reason R
  orvlet agents reinstate <dir> <name> [--version V]
  orvlet agents discover <dir> [--owner <fingerprint>] [--json]
  orvlet agents install <bundle.orvletagent> [--trust <fingerprint>]
  orvlet agents install --catalog <dir> <name> [--version V] [--owner <fingerprint>]
  orvlet agents list [--json]
  orvlet agents credentials <name> [--json]
  orvlet agents bind <name> <server> [--env KEY=VALUE]... [--header "Name: value"]... [--replace]
  orvlet agents check [--json]
  orvlet agents update [<name>...] [--accept-scope]
  orvlet agents remove <name>
  orvlet agents feedback <name> --rating up|down [--message M]
  orvlet agents feedback list --catalog <dir> <name> [--json]

Bundles carry the agent profile, its tool scope and the names of the credentials it needs, never their values.
Installed agents run as custom:<name>. Nothing is sent over the network.
`;

function summarizeScope(m: BundleManifest): string {
  const s = m.toolScope;
  const lines = [
    `  tools: ${s.tools?.join(", ") ?? "all"}${s.disallowedTools?.length ? `; hidden: ${s.disallowedTools.join(", ")}` : ""}`,
    `  MCP servers: ${m.requires.mcpServers.map((r) => `${r.name} (${r.type}; needs ${r.credentials.map((c) => c.name).join(", ") || "no credentials"})`).join("; ") || "none"}`,
  ];
  if (s.permissionMode) lines.push(`  permission mode: ${s.permissionMode}`);
  if (s.defaultPermissionMode) lines.push(`  default permission mode: ${s.defaultPermissionMode} (Full access still needs your confirmation)`);
  return lines.join("\n");
}

function parseEnvPairs(values: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of values) {
    const i = v.indexOf("=");
    if (i <= 0) throw new DomainError("invalid_input", "--env needs KEY=VALUE.");
    out[v.slice(0, i)] = v.slice(i + 1);
  }
  return out;
}

function parseHeaderPairs(values: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of values) {
    const i = v.indexOf(":");
    if (i <= 0) throw new DomainError("invalid_input", `--header needs "Name: value".`);
    out[v.slice(0, i).trim()] = v.slice(i + 1).trim();
  }
  return out;
}

export async function runAgentsCommand(ctx: RunContext, argv: readonly string[], deps: RunDependencies): Promise<number> {
  const [action, ...rest] = argv;
  if (!action || action === "--help" || action === "-h") {
    ctx.stdout.write(AGENTS_USAGE);
    return action ? 0 : 1;
  }
  return await runDomain(ctx, AGENTS_USAGE, async () => {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        json: { type: "boolean" }, version: { type: "string" }, out: { type: "string" }, title: { type: "string" },
        "public-key": { type: "string" }, role: { type: "string" }, label: { type: "string" }, reason: { type: "string" },
        owner: { type: "string" }, trust: { type: "string" }, catalog: { type: "string" }, env: { type: "string", multiple: true },
        header: { type: "string", multiple: true }, replace: { type: "boolean" }, "accept-scope": { type: "boolean" },
        rating: { type: "string" }, message: { type: "string" },
      },
    });
    const io = domainIo(ctx, deps, values.json === true);
    const env = io.env;
    const dirArg = (value: string | undefined, message: string) => resolve(io.cwd, need(value, message));
    switch (action) {
      case "identity": {
        const id = (await loadIdentity(env))!;
        io.out({ fingerprint: id.fingerprint, publicKey: id.publicKey }, `Fingerprint: ${id.fingerprint}\nPublic key:  ${id.publicKey}`);
        return 0;
      }
      case "pack": {
        const name = need(positionals[0], "pack needs an agent name.");
        const version = need(values.version, "--version is required (MAJOR.MINOR.PATCH).");
        const identity = (await loadIdentity(env))!;
        const bundle = await packBundle({ env, cwd: io.cwd, identity, name, version });
        const out = io.path(values.out ?? `${name}-${version}.orvletagent`);
        await writePrivateFile(out, `${JSON.stringify(bundle, null, 1)}\n`);
        io.out({ file: out, name, version, fingerprint: identity.fingerprint, toolScope: bundle.manifest.toolScope, requires: bundle.manifest.requires },
          `Packed ${name} ${version} to ${out}\nSigned by ${identity.fingerprint}\n${summarizeScope(bundle.manifest)}`);
        return 0;
      }
      case "catalog": {
        const [sub, dirRaw, extra] = positionals;
        const dir = dirArg(dirRaw, "catalog needs a folder.");
        const identity = (await loadIdentity(env))!;
        if (sub === "init") {
          const c = await initCatalog(dir, identity, values.title ?? "Shared agents");
          io.out({ dir, owner: c.manifest.owner }, `Created the catalog ${dir}\nOwner: ${c.manifest.owner} (tell members to check this fingerprint)`);
        } else if (sub === "add-member") {
          const role = (values.role ?? "publisher") as "publisher";
          if (role !== "publisher") throw new DomainError("invalid_input", "--role must be publisher.");
          const member = memberFromPublicKey(need(values["public-key"], "--public-key is required."), role, values.label ?? "");
          const c = await changeMembers(dir, identity, (members) => [...members.filter((m) => m.fingerprint !== member.fingerprint), member]);
          io.out({ member, sequence: c.manifest.sequence }, `Added ${member.fingerprint} as ${role}${member.label ? ` (${member.label})` : ""}.`);
        } else if (sub === "remove-member") {
          const fp = need(extra, "remove-member needs a fingerprint.");
          const c = await changeMembers(dir, identity, (members) => members.filter((m) => m.fingerprint !== fp || m.role === "owner"));
          io.out({ removed: fp, sequence: c.manifest.sequence }, `Removed ${fp}. Agents it published now show as "publisher removed".`);
        } else throw new DomainError("invalid_input", "catalog needs init, add-member or remove-member.");
        return 0;
      }
      case "publish": {
        const dir = dirArg(positionals[0], "publish needs a catalog folder.");
        const file = io.path(need(positionals[1], "publish needs a bundle file."));
        const result = await publishToCatalog(dir, await readCatalog(dir), await readFile(file, "utf8"));
        io.out({ name: result.manifest.name, version: result.manifest.version, file: result.file }, `Published ${result.manifest.name} ${result.manifest.version} to ${result.file}`);
        return 0;
      }
      case "suspend":
      case "reinstate": {
        const dir = dirArg(positionals[0], `${action} needs a catalog folder.`);
        const name = need(positionals[1], `${action} needs an agent name.`);
        if (action === "suspend" && !values.reason) throw new DomainError("invalid_input", "--reason is required.");
        const status = await setSuspension({ dir, catalog: await readCatalog(dir), identity: (await loadIdentity(env))!, name, version: values.version ?? "*", ...(values.reason ? { reason: values.reason } : {}), suspend: action === "suspend" });
        io.out(status, `${action === "suspend" ? "Suspended" : "Reinstated"} ${name} ${values.version ?? "(every version)"}.`);
        return 0;
      }
      case "discover": {
        const dir = dirArg(positionals[0], "discover needs a catalog folder.");
        const catalog = await openPinnedCatalog(env, dir, values.owner);
        const entries = await scanCatalog(dir, catalog);
        const view = await Promise.all(entries.map(async (e) => {
          const latest = e.versions.at(-1);
          const publisher = catalog.manifest.members.find((m) => m.fingerprint === e.publisher);
          const feedback = await readFeedback(dir, catalog, e.name);
          return {
            name: e.name,
            latest: latest?.version ?? null,
            versions: e.versions.map((v) => ({ version: v.version, suspended: suspensionOf(e, v.version)?.reason ?? null })),
            description: latest?.bundle.manifest.description ?? "",
            publisher: { fingerprint: e.publisher, label: publisher?.label ?? null, role: publisher?.role ?? "removed" },
            toolScope: latest?.bundle.manifest.toolScope ?? null,
            requires: latest?.bundle.manifest.requires ?? null,
            feedback: { up: feedback.items.filter((f) => f.rating === "up").length, down: feedback.items.filter((f) => f.rating === "down").length },
            rejected: e.rejected,
          };
        }));
        const text = view.map((v) => {
          const latest = entries.find((e) => e.name === v.name)!.versions.at(-1);
          const lines = [`${v.name} ${v.latest ?? "(no valid version)"}  ${v.description}`, `  publisher: ${v.publisher.label || v.publisher.fingerprint} [${v.publisher.role}]  feedback: +${v.feedback.up} -${v.feedback.down}`];
          if (latest) lines.push(summarizeScope(latest.bundle.manifest));
          for (const ver of v.versions) if (ver.suspended !== null) lines.push(`  ${ver.version} suspended: ${ver.suspended}`);
          for (const r of v.rejected) lines.push(`  rejected ${r.file}: ${r.reason}`);
          return lines.join("\n");
        }).join("\n\n");
        io.out({ catalog: { title: catalog.manifest.title, owner: catalog.manifest.owner, members: catalog.manifest.members.map(({ fingerprint, role, label }) => ({ fingerprint, role, label })) }, agents: view },
          `${catalog.manifest.title} (owner ${catalog.manifest.owner})\n\n${text || "No agents yet."}`);
        return 0;
      }
      case "install": {
        const source = await resolveInstallSource({
          env,
          ...(values.catalog ? { catalog: resolve(io.cwd, values.catalog), name: positionals[0] } : { file: io.path(need(positionals[0], "install needs a bundle file or --catalog.")) }),
          ...(values.version ? { version: values.version } : {}), ...(values.trust ? { trust: values.trust } : {}), ...(values.owner ? { owner: values.owner } : {}),
        });
        const record = await installAgent(env, source);
        const creds = await credentialStatus(env, io.cwd, record.manifest);
        io.out({ name: record.name, version: record.version, publisher: record.publisher, profile: `custom:${record.name}`, toolScope: record.manifest.toolScope, credentials: creds },
          [`Installed ${record.name} ${record.version} from ${record.publisher}; use it as custom:${record.name}.`, summarizeScope(record.manifest),
            ...creds.map((c) => `  ${c.server}: ${c.state}${c.missing.length ? ` (bind ${c.missing.join(", ")} with orvlet agents bind ${record.name} ${c.server})` : ""}`)].join("\n"));
        return 0;
      }
      case "list": {
        const installed = (await readInstalled(env)).agents;
        const rows = await Promise.all(installed.map(async (a) => ({
          name: a.name, version: a.version, publisher: a.publisher, state: a.state, catalog: a.catalog,
          credentials: (await credentialStatus(env, io.cwd, a.manifest)).map(({ server, state }) => ({ server, state })),
        })));
        io.out(rows, rows.map((r) => `${r.name} ${r.version}  ${r.state}  ${r.publisher}  ${r.credentials.map((c) => `${c.server}:${c.state}`).join(" ") || "no MCP servers"}`).join("\n") || "No shared agents installed.");
        return 0;
      }
      case "credentials": {
        const agent = await findInstalled(env, need(positionals[0], "credentials needs an agent name."));
        const creds = await credentialStatus(env, io.cwd, agent.manifest);
        io.out(creds, creds.map((c) => `${c.server}: ${c.state}; needs ${c.needs.join(", ") || "nothing"}${c.missing.length ? `; missing ${c.missing.join(", ")}` : ""}`).join("\n") || `${agent.name} uses no MCP servers.`);
        return 0;
      }
      case "bind": {
        const name = need(positionals[0], "bind needs an agent name.");
        const server = need(positionals[1], "bind needs a server name.");
        const pairs = { ...parseEnvPairs(values.env ?? []), ...parseHeaderPairs(values.header ?? []) };
        await bindCredentials({ env, cwd: io.cwd, name, server, values: pairs, replace: values.replace === true });
        io.out({ name, server, set: Object.keys(pairs) }, `Saved ${Object.keys(pairs).join(", ") || "the server"} for ${server} in your own MCP configuration (values not shown).`);
        return 0;
      }
      case "check": {
        const results = await checkAgents(env);
        io.out(results, results.map((r) => `${r.name} ${r.installed}: ${r.state}${r.latest ? ` -> ${r.latest}` : ""}${r.widens?.length ? ` (widens: ${r.widens.join(", ")})` : ""}${r.reason ? ` (${r.reason})` : ""}${r.editedLocally ? " [edited locally]" : ""}`).join("\n") || "No shared agents installed.");
        return 0;
      }
      case "update": {
        const outcomes = await updateAgents(env, positionals, values["accept-scope"] === true);
        io.out(outcomes, outcomes.map((o) => `${o.name}: ${o.action} ${o.version}${o.detail ? ` (${o.detail})` : ""}`).join("\n") || "Nothing to update.");
        return outcomes.some((o) => o.action === "needs --accept-scope") ? 3 : 0;
      }
      case "remove": {
        const name = need(positionals[0], "remove needs an agent name.");
        const result = await removeAgent(env, name);
        io.out(result, result.deleted ? `Removed ${name}. Its MCP credentials stay in your configuration (orvlet mcp remove).` : `Forgot ${name}; ${result.path} was edited and was kept.`);
        return 0;
      }
      case "feedback": {
        if (positionals[0] === "list") {
          const dir = dirArg(values.catalog, "feedback list needs --catalog <dir>.");
          const name = need(positionals[1], "feedback list needs an agent name.");
          const { items, skipped } = await readFeedback(dir, await openPinnedCatalog(env, dir, values.owner), name);
          io.out({ items, skipped }, [...items.map((f) => `${f.rating === "up" ? "+" : "-"} ${f.version} ${f.label || f.by}: ${f.message}`), `${skipped} unsigned or changed files skipped.`].join("\n"));
          return 0;
        }
        const name = need(positionals[0], "feedback needs an agent name.");
        const agent = await findInstalled(env, name);
        if (!agent.catalog) throw new DomainError("refused", `${name} was installed from a file, not a catalog; send your feedback to its publisher yourself.`);
        if (values.rating !== "up" && values.rating !== "down") throw new DomainError("invalid_input", "--rating must be up or down.");
        const file = await writeFeedback({ dir: agent.catalog, identity: (await loadIdentity(env))!, name, version: agent.version, rating: values.rating, message: values.message ?? "" });
        io.out({ file }, `Saved signed feedback to ${file}`);
        return 0;
      }
      default:
        throw new DomainError("invalid_input", `Unknown agents command: ${action}.`);
    }
  });
}
