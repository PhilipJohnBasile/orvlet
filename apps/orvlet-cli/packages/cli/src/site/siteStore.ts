// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Site records (specs/user-owned-sites.md, "Surface and storage"): destinations, sites, viewers and
// publications in private files; viewer wrapping keys only sealed with the OS-backed cipher.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { openSecret, sealSecret, storageRoot } from "../domain-workspace/os-cipher.js";
import { DomainError, readJsonFile, writeJsonFile } from "../domain-workspace/store.js";
import type { Destination, DeployedFile } from "./siteDeploy.js";

export interface Viewer {
  id: string;
  label: string;
  /** `null`: every section. */
  sections: string[] | null;
  salt: string;
  createdAt: string;
  revokedAt?: string;
}
export interface Publication {
  n: number;
  at: string;
  files: DeployedFile[];
  viewers: string[];
  sections: string[];
  sourceSha256: Record<string, string>;
  redactions: number;
}
export interface SiteRecord {
  slug: string;
  name: string;
  folder: string;
  destination: string;
  access: "link" | "passphrase";
  linkId: string;
  siteDir: string;
  link: string;
  createdAt: string;
  viewers: Viewer[];
  publications: Publication[];
  revokedAt?: string;
}
interface Store {
  version: 1;
  destinations: Destination[];
  sites: SiteRecord[];
}

export const sitesRoot = (env: NodeJS.ProcessEnv) => join(storageRoot(env), "sites", "v1");
const storePath = (env: NodeJS.ProcessEnv) => join(sitesRoot(env), "sites.json");
const keysPath = (env: NodeJS.ProcessEnv) => join(sitesRoot(env), "viewer-keys.json");

export async function readStore(env: NodeJS.ProcessEnv): Promise<Store> {
  return await readJsonFile<Store>(storePath(env), () => ({ version: 1, destinations: [], sites: [] }));
}
export async function writeStore(env: NodeJS.ProcessEnv, store: Store): Promise<void> {
  await writeJsonFile(storePath(env), store);
}

export function findSite(store: Store, slug: string): SiteRecord {
  const site = store.sites.find((s) => s.slug === slug);
  if (!site) throw new DomainError("not_found", `No site named ${slug}.`);
  return site;
}
export function findDestination(store: Store, name: string): Destination {
  const d = store.destinations.find((x) => x.name === name);
  if (!d) throw new DomainError("not_found", `No destination named ${name}.`);
  return d;
}

type Keys = Record<string, Record<string, string>>;

export async function saveViewerKey(env: NodeJS.ProcessEnv, slug: string, viewerId: string, key: Buffer): Promise<void> {
  const sealed = await sealSecret(env, key.toString("base64"));
  const keys = await readJsonFile<Keys>(keysPath(env), () => ({}));
  keys[slug] = { ...keys[slug], [viewerId]: sealed };
  await writeJsonFile(keysPath(env), keys);
}

export async function loadViewerKey(env: NodeJS.ProcessEnv, slug: string, viewerId: string): Promise<Buffer> {
  const sealed = (await readJsonFile<Keys>(keysPath(env), () => ({})))[slug]?.[viewerId];
  if (!sealed) throw new DomainError("not_found", `The key of viewer ${viewerId} is missing; revoke the viewer and add them again.`);
  return Buffer.from(await openSecret(env, sealed), "base64");
}

export async function forgetViewerKey(env: NodeJS.ProcessEnv, slug: string, viewerId: string): Promise<void> {
  const keys = await readJsonFile<Keys>(keysPath(env), () => ({}));
  if (keys[slug]) delete keys[slug][viewerId];
  await writeJsonFile(keysPath(env), keys);
}

export const newSalt = () => randomBytes(16);
