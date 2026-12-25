// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// `orvlet site` (specs/user-owned-sites.md): build, preview, deploy, update and revoke static sites
// on destinations the user owns, with data rendered at publish time and per-viewer passphrases.
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { RunContext } from "@orvlet/shared-types";
import type { RunDependencies } from "./cli-types.js";
import { csv, domainIo, need, runDomain } from "./domain-workspace/command.js";
import { DomainError, writePrivateFile } from "./domain-workspace/store.js";
import { buildSite, dataScript, injectHead, readSiteConfig, totalFindings, type BuildReport } from "./site/siteBuild.js";
import { deriveViewerKey, encryptSite, loaderPage, newPassphrase, randomBase32 } from "./site/siteCrypto.js";
import { deploy, linkFor, revokeDeployment, validateRemotePath, type Destination } from "./site/siteDeploy.js";
import { findDestination, findSite, forgetViewerKey, loadViewerKey, newSalt, readStore, saveViewerKey, sitesRoot, writeStore, type SiteRecord } from "./site/siteStore.js";

export const SITE_USAGE = `Usage:
  orvlet site destination add-folder <name> <folder> [--base-url URL]
  orvlet site destination add-sftp <name> --host H --user U --path /remote/base [--port P] [--identity-file F] [--known-hosts F] [--ssh-config F] [--base-url URL]
  orvlet site destination list [--json] | destination remove <name>
  orvlet site build <folder> [--json]
  orvlet site preview <folder> [--open] [--json]
  orvlet site create <folder> --destination <name> --access link|passphrase [--slug S]
  orvlet site viewer add <site> --label L [--sections a,b] | viewer list <site> [--json] | viewer revoke <site> <viewer>
  orvlet site publish <site> [--redact] [--json]
  orvlet site revoke <site>
  orvlet site list [--json] | show <site> [--json]

The data is rendered from your own sources when you publish; the published files hold no credential or connection.
Nothing is uploaded except by publish, viewer revoke and revoke.
`;

const SLUG = /^[a-z0-9][a-z0-9-]{0,47}$/u;

function reportText(r: BuildReport): string {
  const lines = [`${r.name}: ${r.entry}, ${r.pageBytes} bytes, ${r.assets.length} inlined assets`];
  for (const s of r.sections) lines.push(`  data ${s.id}: ${s.kind}, ${s.rows ?? "-"} rows, ${s.bytes} bytes, source sha256 ${s.sourceSha256.slice(0, 12)}`);
  if (r.external.length) lines.push(`  external references (fetched by the viewer's browser): ${r.external.join(", ")}`);
  const findings = r.findings.page + Object.values(r.findings.sections).reduce((a, b) => a + b, 0);
  lines.push(findings ? `  secret scan: ${findings} values found (page ${r.findings.page}; ${Object.entries(r.findings.sections).filter(([, n]) => n).map(([id, n]) => `${id} ${n}`).join(", ") || "no sections"})` : "  secret scan: nothing found");
  return lines.join("\n");
}

async function publishSite(env: NodeJS.ProcessEnv, site: SiteRecord, destination: Destination, redact: boolean): Promise<{ report: BuildReport; publication: SiteRecord["publications"][number] }> {
  const build = await buildSite(site.folder, env, { redact });
  const findings = totalFindings(build.report);
  if (findings > 0 && !redact) {
    throw new DomainError("refused", `The secret scan found ${findings} secret-like values or home folder paths. Remove them, or repeat with --redact to publish them replaced by [REDACTED].`);
  }
  let page: string;
  const active = site.viewers.filter((v) => !v.revokedAt);
  if (site.access === "link") page = injectHead(build.app, dataScript(build.sections));
  else {
    if (active.length === 0) throw new DomainError("refused", "This passphrase site has no active viewer. Add one with orvlet site viewer add.");
    const all = Object.keys(build.sections);
    const grants = [];
    for (const v of active) grants.push({ salt: Buffer.from(v.salt, "base64"), key: await loadViewerKey(env, site.slug, v.id), sections: v.sections ?? all });
    page = loaderPage(site.name, encryptSite(build.app, build.sections, grants));
  }
  const previous = site.publications.at(-1)?.files ?? [];
  const files = await deploy(destination, site.siteDir, [{ path: "index.html", bytes: Buffer.from(page, "utf8") }], previous);
  const publication = {
    n: (site.publications.at(-1)?.n ?? 0) + 1,
    at: new Date().toISOString(),
    files,
    viewers: site.access === "passphrase" ? active.map((v) => v.id) : [],
    sections: Object.keys(build.sections),
    sourceSha256: Object.fromEntries(build.report.sections.map((s) => [s.id, s.sourceSha256])),
    redactions: redact ? findings : 0,
  };
  site.publications.push(publication);
  delete site.revokedAt;
  return { report: build.report, publication };
}

function openInBrowser(path: string): void {
  const child = spawn("open", [path], { stdio: "ignore", detached: true });
  child.on("error", () => undefined);
  child.unref();
}

export async function runSiteCommand(ctx: RunContext, argv: readonly string[], deps: RunDependencies): Promise<number> {
  const [action, ...rest] = argv;
  if (!action || action === "--help" || action === "-h") {
    ctx.stdout.write(SITE_USAGE);
    return action ? 0 : 1;
  }
  return await runDomain(ctx, SITE_USAGE, async () => {
    const { values, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        json: { type: "boolean" }, "base-url": { type: "string" }, host: { type: "string" }, user: { type: "string" }, path: { type: "string" },
        port: { type: "string" }, "identity-file": { type: "string" }, "known-hosts": { type: "string" }, "ssh-config": { type: "string" },
        open: { type: "boolean" }, destination: { type: "string" }, access: { type: "string" }, slug: { type: "string" }, label: { type: "string" },
        sections: { type: "string" }, redact: { type: "boolean" },
      },
    });
    const io = domainIo(ctx, deps, values.json === true);
    const env = io.env;
    const store = await readStore(env);
    const baseUrl = values["base-url"];
    if (baseUrl !== undefined && !/^https?:\/\/[^\s]+$/u.test(baseUrl)) throw new DomainError("invalid_input", "--base-url must be an http or https URL.");
    switch (action) {
      case "destination": {
        const [sub, name, folder] = positionals;
        if (sub === "list") {
          io.out(store.destinations, store.destinations.map((d) => `${d.name}  ${d.kind === "folder" ? d.folder : `sftp ${d.user}@${d.host}:${d.port}${d.path}`}${d.baseUrl ? `  ${d.baseUrl}` : ""}`).join("\n") || "No destinations.");
          return 0;
        }
        const n = need(name, `destination ${sub ?? ""} needs a name.`.replace("  ", " "));
        if (sub === "remove") {
          if (store.sites.some((s) => s.destination === n && !s.revokedAt)) throw new DomainError("refused", `Sites are still published to ${n}; revoke them first.`);
          store.destinations = store.destinations.filter((d) => d.name !== n);
          await writeStore(env, store);
          io.out({ removed: n }, `Removed the destination ${n}; nothing published was deleted.`);
          return 0;
        }
        if (store.destinations.some((d) => d.name === n)) throw new DomainError("conflict", `A destination named ${n} already exists.`);
        let destination: Destination;
        if (sub === "add-folder") {
          const path = io.path(need(folder, "add-folder needs a folder."));
          if (!(await stat(path).then((s) => s.isDirectory(), () => false))) throw new DomainError("not_found", `${path} is not an existing folder.`);
          destination = { name: n, kind: "folder", folder: path, ...(baseUrl ? { baseUrl } : {}) };
        } else if (sub === "add-sftp") {
          const port = Number(values.port ?? "22");
          if (!Number.isInteger(port) || port < 1 || port > 65535) throw new DomainError("invalid_input", "--port must be 1-65535.");
          const host = need(values.host, "--host is required.");
          const user = need(values.user, "--user is required.");
          if (!/^[A-Za-z0-9.:_-]+$/u.test(host) || !/^[A-Za-z0-9._-]+$/u.test(user)) throw new DomainError("invalid_input", "--host and --user may contain only letters, digits and . : _ -.");
          const file = (v: string | undefined) => (v ? io.path(v) : undefined);
          destination = {
            name: n, kind: "sftp", host, user, port, path: validateRemotePath(need(values.path, "--path is required.")),
            ...(file(values["identity-file"]) ? { identityFile: file(values["identity-file"])! } : {}),
            ...(file(values["known-hosts"]) ? { knownHosts: file(values["known-hosts"])! } : {}),
            ...(file(values["ssh-config"]) ? { sshConfig: file(values["ssh-config"])! } : {}),
            ...(baseUrl ? { baseUrl } : {}),
          };
        } else throw new DomainError("invalid_input", "destination needs add-folder, add-sftp, list or remove.");
        store.destinations.push(destination);
        await writeStore(env, store);
        io.out(destination, `Added the destination ${n}.`);
        return 0;
      }
      case "build":
      case "preview": {
        const folder = io.path(need(positionals[0], `${action} needs a site folder.`));
        const build = await buildSite(folder, env, { redact: false });
        if (action === "build") {
          io.out(build.report, reportText(build.report));
          return 0;
        }
        const slug = build.report.name.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "").slice(0, 48) || "site";
        const out = join(sitesRoot(env), "previews", slug, "index.html");
        await writePrivateFile(out, injectHead(build.app, dataScript(build.sections)));
        if (values.open) openInBrowser(out);
        io.out({ preview: out, report: build.report }, `Preview (this Mac only): ${out}\n${reportText(build.report)}`);
        return 0;
      }
      case "create": {
        const folder = io.path(need(positionals[0], "create needs a site folder."));
        const config = await readSiteConfig(folder);
        const destination = findDestination(store, need(values.destination, "--destination is required."));
        const access = values.access;
        if (access !== "link" && access !== "passphrase") throw new DomainError("invalid_input", "--access must be link or passphrase.");
        const slug = values.slug ?? (config.name.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "").slice(0, 48) || "site");
        if (!SLUG.test(slug)) throw new DomainError("invalid_input", `--slug must match ${SLUG.source}.`);
        if (store.sites.some((s) => s.slug === slug)) throw new DomainError("conflict", `A site named ${slug} already exists.`);
        const linkId = randomBase32(26).toLowerCase();
        const siteDir = `${slug}-${linkId}`;
        const site: SiteRecord = { slug, name: config.name, folder: isAbsolute(folder) ? folder : resolve(folder), destination: destination.name, access, linkId, siteDir, link: linkFor(destination, siteDir), createdAt: new Date().toISOString(), viewers: [], publications: [] };
        store.sites.push(site);
        await writeStore(env, store);
        io.out(site, `Created the site ${slug} (${access}). Link after publishing: ${site.link}`);
        return 0;
      }
      case "viewer": {
        const [sub, slug, viewerId] = positionals;
        const site = findSite(store, need(slug, "viewer needs a site."));
        if (sub === "list") {
          io.out(site.viewers.map(({ id, label, sections, createdAt, revokedAt }) => ({ id, label, sections, createdAt, revokedAt })),
            site.viewers.map((v) => `${v.id}  ${v.label}  sections: ${v.sections?.join(", ") ?? "all"}  ${v.revokedAt ? `revoked ${v.revokedAt}` : "active"}`).join("\n") || "No viewers.");
          return 0;
        }
        if (site.access !== "passphrase") throw new DomainError("invalid_input", "Viewers are for passphrase sites; a link site is open to anyone with the link.");
        if (sub === "add") {
          const label = need(values.label, "--label is required.");
          const sections = values.sections === undefined ? null : csv(values.sections);
          if (sections) {
            const ids = (await readSiteConfig(site.folder)).data.map((d) => d.id);
            const unknown = sections.filter((s) => !ids.includes(s));
            if (unknown.length) throw new DomainError("invalid_input", `Unknown data sections: ${unknown.join(", ")}.`);
          }
          const id = `v${site.viewers.length + 1}`;
          const passphrase = newPassphrase();
          const salt = newSalt();
          await saveViewerKey(env, site.slug, id, await deriveViewerKey(passphrase, salt));
          site.viewers.push({ id, label, sections, salt: salt.toString("base64"), createdAt: new Date().toISOString() });
          await writeStore(env, store);
          io.out({ id, label, sections, passphrase }, `Added viewer ${id} (${label}). Passphrase (shown once, give it to them yourself):\n${passphrase}\nIt opens the site after the next publish.`);
          return 0;
        }
        if (sub === "revoke") {
          const viewer = site.viewers.find((v) => v.id === viewerId);
          if (!viewer) throw new DomainError("not_found", `No viewer ${viewerId ?? ""} on ${site.slug}.`);
          viewer.revokedAt ??= new Date().toISOString();
          let republished = false;
          if (site.publications.length > 0 && !site.revokedAt && site.viewers.some((v) => !v.revokedAt)) {
            await publishSite(env, site, findDestination(store, site.destination), (site.publications.at(-1)?.redactions ?? 0) > 0);
            republished = true;
          } else if (site.publications.length > 0 && !site.revokedAt) {
            await revokeDeployment(findDestination(store, site.destination), site.siteDir, site.publications.at(-1)!.files);
            site.revokedAt = new Date().toISOString();
          }
          await writeStore(env, store);
          // Forgotten only once the new publication (without this viewer) is recorded.
          await forgetViewerKey(env, site.slug, viewer.id);
          io.out({ revoked: viewer.id, republished, siteRevoked: site.revokedAt !== undefined },
            republished
              ? `Revoked ${viewer.id} and republished with new keys; that passphrase no longer opens the published site. A copy they already saved cannot be recalled.`
              : site.revokedAt ? `Revoked ${viewer.id}; it was the last viewer, so the site was taken down.` : `Revoked ${viewer.id}.`);
          return 0;
        }
        throw new DomainError("invalid_input", "viewer needs add, list or revoke.");
      }
      case "publish": {
        const site = findSite(store, need(positionals[0], "publish needs a site."));
        const { report, publication } = await publishSite(env, site, findDestination(store, site.destination), values.redact === true);
        await writeStore(env, store);
        io.out({ link: site.link, publication, report }, `Published ${site.slug} (publication ${publication.n}) to ${site.link}\n${reportText(report)}`);
        return 0;
      }
      case "revoke": {
        const site = findSite(store, need(positionals[0], "revoke needs a site."));
        const last = site.publications.at(-1);
        if (!last || site.revokedAt) throw new DomainError("invalid_input", `${site.slug} is not published.`);
        const result = await revokeDeployment(findDestination(store, site.destination), site.siteDir, last.files);
        site.revokedAt = new Date().toISOString();
        await writeStore(env, store);
        io.out(result, `Revoked ${site.slug}: removed ${result.removed.join(", ") || "nothing"}${result.kept.length ? `; kept changed files ${result.kept.join(", ")}` : ""}.`);
        return 0;
      }
      case "list":
        io.out(store.sites.map(({ slug, name, access, link, destination, revokedAt, publications }) => ({ slug, name, access, link, destination, publications: publications.length, revokedAt })),
          store.sites.map((s) => `${s.slug}  ${s.access}  ${s.revokedAt ? "revoked" : s.publications.length ? `published (${s.publications.length})` : "not published"}  ${s.link}`).join("\n") || "No sites.");
        return 0;
      case "show": {
        const site = findSite(store, need(positionals[0], "show needs a site."));
        io.out(site, `${site.slug} (${site.name}), ${site.access}, ${site.destination}\n  link: ${site.link}\n  viewers: ${site.viewers.map((v) => `${v.id} ${v.label}${v.revokedAt ? " (revoked)" : ""}`).join(", ") || "none"}\n  publications: ${site.publications.map((p) => `${p.n} ${p.at}`).join(", ") || "none"}${site.revokedAt ? `\n  revoked ${site.revokedAt}` : ""}`);
        return 0;
      }
      default:
        throw new DomainError("invalid_input", `Unknown site command: ${action}.`);
    }
  });
}
