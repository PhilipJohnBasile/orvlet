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
export async function omlxFixture() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "orvlet-omlx-row3249-")));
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
  for (const version of ["0.7.2", "0.7.3"]) {
    await writeFile(join(source, "LICENSE"), "MIT fixture license; NOT an upstream binary\n");
    await writeFile(join(source, "server.cjs"), `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');
if(process.argv.includes('-c')) { const c=process.argv[process.argv.indexOf('-c')+1]; if(c.includes('shutil.copyfile')) fs.writeFileSync('PYTHON-LICENSE.txt','PSF fixture'); else console.log('${version}'); process.exit(0); }
const port=Number(process.argv[process.argv.indexOf('--port')+1]);
fs.writeFileSync(path.join(process.env.HOME,'environment.json'),JSON.stringify(process.env));
if(fs.existsSync(path.join(process.env.HOME,'delay-listen'))) setInterval(()=>{},1000);
else require('node:http').createServer((req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify(req.url==='/health'?{status:'healthy'}:{status:'ok',version:'${version}'}));}).listen(port,'127.0.0.1');
process.on('SIGTERM',()=>process.exit(0));
`);
    await git("add", "LICENSE", "server.cjs"); await git("commit", "--quiet", "-m", version);
    revisions.push({ tag: `v${version}`, commit: await git("rev-parse", "HEAD") });
  }
  const python = join(tools, "python3.12");
  await writeFile(python, `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');
const args=process.argv;
if(args.includes('-c')) {console.log('3.12.16');process.exit(0);}
if(args.includes('venv')) {const dest=args.at(-1);fs.mkdirSync(path.join(dest,'bin'),{recursive:true});fs.copyFileSync(__filename,path.join(dest,'bin','python'));fs.chmodSync(path.join(dest,'bin','python'),0o755);process.exit(0);}
if(args.includes('pip')) {
 if(fs.existsSync(path.join('${tools}','fail'))) process.exit(23);
 const root=process.cwd();fs.copyFileSync(path.join(root,'src','server.cjs'),path.join(root,'venv','bin','python'));fs.chmodSync(path.join(root,'venv','bin','python'),0o755);fs.writeFileSync(path.join(root,'pip-report.json'),JSON.stringify(process.env));process.exit(0);
}
process.exit(12);
`);
  await chmod(python, 0o755);
  const recipe = { ...managedEngineRecipe("omlx"), revisions };
  const environment = { ...process.env, PATH: `${tools}:${process.env.PATH}`, OMLX_BASE_PATH: "/external/data", HF_HOME: "/external/hf", PIP_EXTRA_INDEX_URL: "https://external.invalid" };
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("No loopback port allocated.");
  const port = address.port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const manager = (overrides: Partial<ManagedEngineManagerDependencies> = {}) => createManagedEngineManager({
    root, logger: { info() {}, warn() {} }, recipes: [recipe], sourceUrlFor: () => source,
    tools: { git: "/usr/bin/git", python3: python, compiler: "/usr/bin/clang++" },
    readEnvironment: async () => environment, portFor: () => port,
    pollIntervalMs: 10, readyTimeoutMs: 4000, stopTimeoutMs: 1000, ...overrides,
  });
  const record = async () => JSON.parse(await readFile(join(root, "omlx", "install.json"), "utf8"));
  return { directory, source, tools, root, python, recipe, environment, manager, record };
}
