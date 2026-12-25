// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Run with: pnpm exec tsx --test sdk/node/test/package-install.test.ts (from the repository root;
// the embedding check needs the built CLI bundle). The SDK as a package (specs/headless-server.md,
// "Node SDK distribution"): `npm pack` builds the tarball through `prepack`; a separate Node project
// installs that tarball offline, imports `@orvlet/sdk` by name, type-checks against the shipped
// declarations, and embeds the real `orvlet acp` against a scripted model on 127.0.0.1 in an
// isolated HOME. npm runs with an isolated cache and configuration and an unreachable loopback
// registry, so nothing is downloaded or published.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

const exec = promisify(execFile);
const SDK_DIR = resolve(import.meta.dirname, "..");
const REPO_ROOT = resolve(SDK_DIR, "..", "..");
const NPM_CLI = join(resolve(process.execPath, "..", ".."), "lib", "node_modules", "npm", "bin", "npm-cli.js");

let work: string;
let npmEnv: NodeJS.ProcessEnv;
let tarball: string;
let packedFiles: string[];
let hadDist: boolean;

async function npm(args: string[], cwd: string) {
  return exec(process.execPath, [NPM_CLI, ...args], { cwd, env: npmEnv, maxBuffer: 16 * 1024 * 1024 });
}

before(async () => {
  work = await mkdtemp(join(tmpdir(), "orvlet-sdk-package-"));
  hadDist = existsSync(join(SDK_DIR, "dist"));
  const userConfig = join(work, "user-npmrc");
  const globalConfig = join(work, "global-npmrc");
  await Promise.all([writeFile(userConfig, ""), writeFile(globalConfig, "")]);
  npmEnv = {
    PATH: process.env.PATH,
    HOME: join(work, "home"),
    npm_config_cache: join(work, "npm-cache"),
    npm_config_userconfig: userConfig,
    npm_config_globalconfig: globalConfig,
    // Unreachable on purpose: any registry request fails instead of reaching the network.
    npm_config_registry: "http://127.0.0.1:9/",
    npm_config_offline: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
    npm_config_loglevel: "error",
  };
  await mkdir(npmEnv.HOME!, { recursive: true });
  const packed = await npm(["pack", "--json", "--pack-destination", work], SDK_DIR);
  const [result] = JSON.parse(packed.stdout.slice(packed.stdout.indexOf("["))) as Array<{
    filename: string;
    files: Array<{ path: string }>;
  }>;
  tarball = join(work, result!.filename);
  packedFiles = result!.files.map((file) => file.path).sort();
});

after(async () => {
  if (!hadDist) await rm(join(SDK_DIR, "dist"), { recursive: true, force: true });
  await rm(work, { recursive: true, force: true });
});

test("npm pack ships the built module, declarations, README, LICENSE and NOTICE and nothing else", async () => {
  assert.equal(tarball.endsWith("orvlet-sdk-0.1.0.tgz"), true, tarball);
  for (const required of ["LICENSE", "NOTICE.md", "README.md", "package.json", "dist/index.js", "dist/index.d.ts", "dist/acp-client.js", "dist/serve-client.js", "dist/embed-host.js", "dist/browser/chat-ui.js", "dist/browser/chat-frame.js"]) {
    assert.ok(packedFiles.includes(required), `${required} is packed: ${packedFiles.join(", ")}`);
  }
  const unexpected = packedFiles.filter(
    (path) => !["LICENSE", "NOTICE.md", "README.md", "package.json"].includes(path) && !/^dist\/(browser\/)?[\w-]+\.(js|d\.ts)$/u.test(path),
  );
  assert.deepEqual(unexpected, [], "no sources, tests or configuration are packed");
  // The shipped notices are the project's own.
  assert.equal(await readFile(join(SDK_DIR, "LICENSE"), "utf8"), await readFile(join(REPO_ROOT, "LICENSE"), "utf8"));
  assert.equal(await readFile(join(SDK_DIR, "NOTICE.md"), "utf8"), await readFile(join(REPO_ROOT, "NOTICE.md"), "utf8"));
});

test("the packed README links nowhere outside the package and the publish is public by configuration", async () => {
  const readme = await readFile(join(SDK_DIR, "README.md"), "utf8");
  const targets = [...readme.matchAll(/\]\(([^)\s]*)\)/gu)].map((match) => match[1]!);
  const broken = targets.filter((target) => !target.startsWith("https://") && !target.startsWith("#"));
  assert.deepEqual(broken, [], "relative links would be broken on the registry page");
  const manifest = JSON.parse(await readFile(join(SDK_DIR, "package.json"), "utf8")) as { publishConfig?: { access?: string } };
  assert.equal(manifest.publishConfig?.access, "public");
});

test("npm publish --dry-run accepts the package without contacting a registry", async () => {
  const { stdout } = await npm(["publish", "--dry-run", "--json"], SDK_DIR);
  type Report = { id?: string; name?: string; version?: string; files?: unknown[] };
  // npm 10 prints the report itself; npm 11 keys it by package name.
  const parsed = JSON.parse(stdout.slice(stdout.indexOf("{"))) as Report & Record<string, Report | undefined>;
  const report: Report = parsed["@orvlet/sdk"] ?? parsed;
  assert.equal(report.name, "@orvlet/sdk");
  assert.equal(report.version, "0.1.0");
  assert.equal(report.id, "@orvlet/sdk@0.1.0");
});

test("a separate project installs the tarball offline, imports @orvlet/sdk and type-checks against it", async () => {
  const consumer = join(work, "consumer");
  await mkdir(consumer);
  await writeFile(join(consumer, "package.json"), JSON.stringify({ name: "sdk-consumer", private: true, type: "module" }));
  await npm(["install", tarball], consumer);
  const installed = JSON.parse(await readFile(join(consumer, "node_modules", "@orvlet", "sdk", "package.json"), "utf8")) as {
    name: string;
    dependencies?: unknown;
  };
  assert.equal(installed.name, "@orvlet/sdk");
  assert.equal(installed.dependencies, undefined);
  const lock = JSON.parse(await readFile(join(consumer, "package-lock.json"), "utf8")) as { packages: Record<string, unknown> };
  assert.deepEqual(Object.keys(lock.packages).sort(), ["", "node_modules/@orvlet/sdk"], "no other packages are installed");

  const loaded = await exec(process.execPath, [
    "--input-type=module",
    "-e",
    'const sdk = await import("@orvlet/sdk"); console.log(JSON.stringify(Object.keys(sdk).sort()));',
  ], { cwd: consumer });
  const exports = JSON.parse(loaded.stdout) as string[];
  for (const name of ["OrvletAcpClient", "OrvletServeClient", "allowOnceIf", "OrvletAcpError", "OrvletServeError"]) {
    assert.ok(exports.includes(name), `${name} is exported`);
  }

  await writeFile(
    join(consumer, "embed.ts"),
    [
      'import { allowOnceIf, OrvletAcpClient, OrvletServeClient, type PermissionRequest } from "@orvlet/sdk";',
      "const handler = allowOnceIf((request: PermissionRequest) => request.kind === \"read\");",
      "export async function run(cwd: string): Promise<string> {",
      "  const client = await OrvletAcpClient.start({ approvalHandler: handler, cwd });",
      "  const session = await client.newSession({ cwd });",
      "  const result = await client.prompt(session.sessionId, \"hello\");",
      "  await client.close();",
      "  return result.text;",
      "}",
      "export const server = new OrvletServeClient({ url: \"http://127.0.0.1:4747\", token: \"t\" });",
    ].join("\n"),
  );
  await writeFile(
    join(consumer, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        noEmit: true,
        types: ["node"],
        typeRoots: [join(REPO_ROOT, "node_modules", "@types")],
      },
      files: ["embed.ts"],
    }),
  );
  await exec(process.execPath, [join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.json"], { cwd: consumer });
});

let model: FakeModel | undefined;
let home: TestHome | undefined;
after(async () => {
  await model?.close();
  await home?.cleanup();
});

test("the installed package embeds the real orvlet acp in a plain Node program", { skip: !cliBundleAvailable, timeout: 180_000 }, async () => {
  const consumer = join(work, "consumer");
  assert.ok(existsSync(join(consumer, "node_modules", "@orvlet", "sdk")), "the previous test installed the package");
  model = await startFakeModel([]);
  home = await createTestHome(model.port, "orvlet-sdk-package-");
  model.script.push({ text: ["Hello from ", "the installed SDK."] });
  await writeFile(
    join(consumer, "embed.mjs"),
    [
      'import { OrvletAcpClient } from "@orvlet/sdk";',
      "const [cli, cwd] = process.argv.slice(2);",
      "const client = await OrvletAcpClient.start({ command: [process.execPath, cli], cwd });",
      "try {",
      "  const session = await client.newSession({ cwd });",
      "  const result = await client.prompt(session.sessionId, \"Say hello\");",
      "  console.log(JSON.stringify({ text: result.text, stopReason: result.stopReason }));",
      "} finally {",
      "  await client.close();",
      "}",
    ].join("\n"),
  );
  const { stdout } = await exec(process.execPath, ["embed.mjs", CLI_BUNDLE, home.workspace], {
    cwd: consumer,
    env: home.env,
    timeout: 150_000,
  });
  assert.deepEqual(JSON.parse(stdout.trim().split("\n").at(-1)!), { text: "Hello from the installed SDK.", stopReason: "end_turn" });
});
