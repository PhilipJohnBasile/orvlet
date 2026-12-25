// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Run with: pnpm exec tsx --test sdk/node/test/registry-install.test.ts (from the repository root;
// the embedding checks need the built CLI bundle, and the desktop-app check an installed
// /Applications/Orvlet.app). The registry path of a third-party project (specs/headless-server.md,
// "Node SDK distribution"): publish, `npm view`, `npm install @orvlet/sdk` by name into a fresh
// project, then embed the agent from the installed package without `command`.
//
// By default the registry is a FIXTURE on 127.0.0.1 (test/support/fixtureRegistry.ts), never
// npmjs.com. After a real publication the owner runs the same test against the real registry:
//   ORVLET_SDK_REGISTRY=https://registry.npmjs.org/ pnpm exec tsx --test sdk/node/test/registry-install.test.ts
// (optionally ORVLET_SDK_VERSION=<version>); it then publishes nothing and downloads only
// @orvlet/sdk from that registry. npm always runs with an isolated cache, HOME and configuration.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test, { after, before } from "node:test";
import {
  CLI_BUNDLE,
  cliBundleAvailable,
  createTestHome,
  startFakeModel,
  type FakeModel,
  type TestHome,
} from "../../../tests/support/headlessServer.ts";
import { startFixtureRegistry, type FixtureRegistry } from "./support/fixtureRegistry.ts";

const exec = promisify(execFile);
const SDK_DIR = resolve(import.meta.dirname, "..");
const REPO_ROOT = resolve(SDK_DIR, "..", "..");
const NPM_CLI = join(resolve(process.execPath, "..", ".."), "lib", "node_modules", "npm", "bin", "npm-cli.js");
const REAL_REGISTRY = process.env.ORVLET_SDK_REGISTRY?.trim();
const DESKTOP_APP = "/Applications/Orvlet.app";
const DESKTOP_HELPER = join(DESKTOP_APP, "Contents", "Frameworks", "Orvlet Helper.app", "Contents", "MacOS", "Orvlet Helper");
const DESKTOP_AGENT = join(DESKTOP_APP, "Contents", "Resources", "orvlet", "orvlet.cjs");
const desktopAppInstalled = process.platform === "darwin" && existsSync(DESKTOP_HELPER) && existsSync(DESKTOP_AGENT);

let work: string;
let npmEnv: NodeJS.ProcessEnv;
let registryUrl: string;
let registry: FixtureRegistry | undefined;
let version: string;
let viewedIntegrity: string;
let hadDist: boolean;
const consumer = () => join(work, "consumer");

async function npm(args: string[], cwd: string) {
  return exec(process.execPath, [NPM_CLI, ...args], { cwd, env: npmEnv, maxBuffer: 16 * 1024 * 1024, timeout: 300_000 });
}

before(async () => {
  work = await mkdtemp(join(tmpdir(), "orvlet-sdk-registry-"));
  hadDist = existsSync(join(SDK_DIR, "dist"));
  version = process.env.ORVLET_SDK_VERSION?.trim()
    || (JSON.parse(await readFile(join(SDK_DIR, "package.json"), "utf8")) as { version: string }).version;
  if (!REAL_REGISTRY) registry = await startFixtureRegistry("fixture-token-not-a-credential");
  registryUrl = REAL_REGISTRY ? (REAL_REGISTRY.endsWith("/") ? REAL_REGISTRY : `${REAL_REGISTRY}/`) : registry!.url;
  const userConfig = join(work, "user-npmrc");
  const globalConfig = join(work, "global-npmrc");
  await Promise.all([writeFile(userConfig, registry ? `${registry.authLine}\n` : ""), writeFile(globalConfig, "")]);
  npmEnv = {
    PATH: process.env.PATH,
    HOME: join(work, "home"),
    npm_config_cache: join(work, "npm-cache"),
    npm_config_userconfig: userConfig,
    npm_config_globalconfig: globalConfig,
    npm_config_registry: registryUrl,
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
    npm_config_loglevel: "error",
  };
  await mkdir(npmEnv.HOME!, { recursive: true });
  if (registry) {
    // `npm publish` builds through `prepack` and uploads to the fixture; nothing leaves 127.0.0.1.
    await npm(["publish", "--json"], SDK_DIR);
  }
});

after(async () => {
  if (!hadDist && !REAL_REGISTRY) await rm(join(SDK_DIR, "dist"), { recursive: true, force: true });
  await registry?.close();
  await rm(work, { recursive: true, force: true });
});

test("the fixture registry accepted the publish as public with a tarball matching its integrity", { skip: Boolean(REAL_REGISTRY) }, () => {
  assert.deepEqual(registry!.publishedAccess, ["public"], "publishConfig.access makes the scoped publish public without a flag");
  assert.deepEqual([...registry!.tarballs.keys()], [`/@orvlet/sdk/-/sdk-${version}.tgz`]);
});

test("npm view reports the published version and its integrity", async () => {
  const { stdout } = await npm(["view", `@orvlet/sdk@${version}`, "name", "version", "license", "dist.integrity", "--json"], work);
  const view = JSON.parse(stdout) as { name: string; version: string; license: string; "dist.integrity": string };
  assert.equal(view.name, "@orvlet/sdk");
  assert.equal(view.version, version);
  assert.equal(view.license, "Apache-2.0");
  assert.match(view["dist.integrity"], /^sha512-/u);
  viewedIntegrity = view["dist.integrity"];
});

test("a fresh project installs @orvlet/sdk by name from the registry and nothing else", async () => {
  await mkdir(consumer());
  await writeFile(join(consumer(), "package.json"), JSON.stringify({ name: "sdk-registry-consumer", private: true, type: "module" }));
  await npm(["install", `@orvlet/sdk@${version}`], consumer());
  const lock = JSON.parse(await readFile(join(consumer(), "package-lock.json"), "utf8")) as {
    packages: Record<string, { version?: string; resolved?: string; integrity?: string }>;
  };
  assert.deepEqual(Object.keys(lock.packages).sort(), ["", "node_modules/@orvlet/sdk"]);
  const entry = lock.packages["node_modules/@orvlet/sdk"]!;
  assert.equal(entry.version, version);
  assert.ok(entry.resolved?.startsWith(registryUrl.replace(/\/$/u, "")), `${entry.resolved} comes from ${registryUrl}`);
  assert.equal(entry.integrity, viewedIntegrity);

  const installed = join(consumer(), "node_modules", "@orvlet", "sdk");
  const files = (await readdir(installed, { recursive: true })).map(String).sort();
  for (const required of ["LICENSE", "NOTICE.md", "README.md", "package.json", "dist/index.js", "dist/index.d.ts", "dist/acp-client.js"]) {
    assert.ok(files.includes(required), `${required} is installed`);
  }
  assert.equal(await readFile(join(installed, "LICENSE"), "utf8"), await readFile(join(REPO_ROOT, "LICENSE"), "utf8"));
  assert.equal(await readFile(join(installed, "NOTICE.md"), "utf8"), await readFile(join(REPO_ROOT, "NOTICE.md"), "utf8"));
  if (registry) {
    const other = registry.requests.filter(
      (request) => !["PUT /@orvlet/sdk", "GET /@orvlet/sdk", `GET /@orvlet/sdk/-/sdk-${version}.tgz`].includes(request),
    );
    assert.deepEqual(other, [], "npm asked the registry for nothing but @orvlet/sdk");
  }

  await writeFile(
    join(consumer(), "embed.mjs"),
    [
      'import { OrvletAcpClient, resolveOrvletCommand } from "@orvlet/sdk";',
      "const cwd = process.argv[2];",
      "const { source } = await resolveOrvletCommand();",
      "const client = await OrvletAcpClient.start({ cwd });",
      "try {",
      "  const session = await client.newSession({ cwd });",
      '  const result = await client.prompt(session.sessionId, "Say hello");',
      "  console.log(JSON.stringify({ source, text: result.text, stopReason: result.stopReason }));",
      "} finally {",
      "  await client.close();",
      "}",
    ].join("\n"),
  );
});

let model: FakeModel | undefined;
const homes: TestHome[] = [];
after(async () => {
  await model?.close();
  await Promise.all(homes.map((home) => home.cleanup()));
});

async function embed(env: (home: TestHome) => NodeJS.ProcessEnv, reply: string) {
  model ??= await startFakeModel([]);
  const home = await createTestHome(model.port, "orvlet-sdk-registry-home-");
  homes.push(home);
  model.script.push({ text: [reply.slice(0, 6), reply.slice(6)] });
  const { stdout } = await exec(process.execPath, ["embed.mjs", home.workspace], {
    cwd: consumer(),
    env: env(home),
    timeout: 170_000,
  });
  return JSON.parse(stdout.trim().split("\n").at(-1)!) as { source: string; text: string; stopReason: string };
}

test("the registry-installed package embeds the real orvlet acp named by ORVLET_CLI", { skip: !cliBundleAvailable, timeout: 180_000 }, async () => {
  assert.ok(existsSync(join(consumer(), "node_modules", "@orvlet", "sdk")), "the previous test installed the package");
  const result = await embed((home) => ({ ...home.env, ORVLET_CLI: CLI_BUNDLE }), "Hello from the registry package.");
  assert.deepEqual(result, { source: "ORVLET_CLI", text: "Hello from the registry package.", stopReason: "end_turn" });
});

test(
  "with no ORVLET_CLI and no orvlet on PATH it finds and embeds the agent of the installed desktop app",
  { skip: !desktopAppInstalled && "no complete /Applications/Orvlet.app", timeout: 180_000 },
  async () => {
    const path = "/usr/bin:/bin";
    for (const dir of path.split(":")) assert.equal(existsSync(join(dir, "orvlet")), false, `no orvlet in ${dir}`);
    const result = await embed((home) => {
      const env: NodeJS.ProcessEnv = { ...home.env, PATH: path };
      delete env.ORVLET_CLI;
      return env;
    }, "Hello from the desktop app's agent.");
    assert.deepEqual(result, { source: "desktop-app", text: "Hello from the desktop app's agent.", stopReason: "end_turn" });
  },
);
