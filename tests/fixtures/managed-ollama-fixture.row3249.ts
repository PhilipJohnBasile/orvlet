/** Local source/build stand-ins only. Production manager, Git fetch, loopback and owned children are real. */
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { managedEngineRecipe } from "../../packages/shared/src/managed-engine-installs.ts";
import { createManagedEngineManager, type ManagedEngineManagerDependencies } from "../../packages/desktop/src/main/managedEngines/managedEngineManager.ts";

const run = promisify(execFile);
export async function ollamaFixture() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "orvlet-ollama-row3249-")));
  const source = join(directory, "source");
  const tools = join(directory, "tools");
  const root = join(directory, "engines");
  await mkdir(source); await mkdir(tools);
  const git = async (...args: string[]) => (await run("/usr/bin/git", args, { cwd: source, env: {
    ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  } })).stdout.trim();
  await git("init", "--quiet", "--template=");
  const revisions = [];
  for (const version of ["0.11.3", "0.11.4"]) {
    await writeFile(join(source, "LICENSE"), "MIT fixture license; NOT an upstream binary\n");
    await writeFile(join(source, "server.cjs"), `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('ollama version is ${version}'); process.exit(0); }
if (process.argv[2] !== 'serve') process.exit(12);
const origin = new URL(process.env.OLLAMA_HOST);
fs.writeFileSync(require('node:path').join(process.env.HOME, 'environment.json'), JSON.stringify({home:process.env.HOME,models:process.env.OLLAMA_MODELS,host:process.env.OLLAMA_HOST,noPrune:process.env.OLLAMA_NOPRUNE,unexpected:process.env.OLLAMA_ORIGINS}));
if (fs.existsSync(require('node:path').join(process.env.HOME, 'delay-listen'))) setInterval(()=>{},1000);
else require('node:http').createServer((req,res)=> {res.setHeader('content-type','application/json'); res.end(JSON.stringify({version:'${version}'}));}).listen(Number(origin.port),origin.hostname);
process.on('SIGTERM',()=>process.exit(0));
`);
    await git("add", "LICENSE", "server.cjs"); await git("commit", "--quiet", "-m", version);
    revisions.push({ tag: `v${version}`, commit: await git("rev-parse", "HEAD") });
  }
  const go = join(tools, "go");
  await writeFile(go, `#!/usr/bin/env node
const fs = require('node:fs'); const path=require('node:path');
if(process.argv[2]==='version'){ console.log('go version go1.26.4 darwin/arm64'); process.exit(0); }
if(fs.existsSync(path.join(__dirname,'fail'))) process.exit(23);
const build=()=>{
const target=process.argv[process.argv.indexOf('-o')+1];
fs.copyFileSync(path.join(process.cwd(),'server.cjs'),target);fs.chmodSync(target,0o755);
fs.writeFileSync(path.join(process.cwd(),'build-environment.json'),JSON.stringify(process.env));
};
if(fs.existsSync(path.join(__dirname,'slow'))) setTimeout(build,60000); else build();
`);
  await chmod(go, 0o755);
  const recipe = { ...managedEngineRecipe("ollama"), revisions };
  const environment = { ...process.env, PATH: `${tools}:${process.env.PATH}`, OLLAMA_HOST: "http://external.invalid:1", OLLAMA_MODELS: "/external/models", OLLAMA_ORIGINS: "*" };
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("No loopback port allocated.");
  const port = address.port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const manager = (overrides: Partial<ManagedEngineManagerDependencies> = {}) => createManagedEngineManager({
    root, logger: { info() {}, warn() {} }, recipes: [recipe], sourceUrlFor: () => source,
    tools: { git: "/usr/bin/git", go, compiler: "/usr/bin/clang++" },
    readEnvironment: async () => environment, portFor: () => port,
    pollIntervalMs: 10, readyTimeoutMs: 4000, stopTimeoutMs: 1000, ...overrides,
  });
  const record = async () => JSON.parse(await readFile(join(root, "ollama", "install.json"), "utf8"));
  return { directory, source, tools, root, go, recipe, environment, manager, record };
}
