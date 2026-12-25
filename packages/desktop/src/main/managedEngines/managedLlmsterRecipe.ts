import { initializeLlmster } from "./managedLlmsterInitialize.js";
/** Official full distribution bootstrap; retained HOME/data never belongs to removable code. */
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ManagedEngineBuild, ManagedEngineRecipe, ManagedEngineRevision } from "@orvlet/shared/managed-engine-installs";
import type { PlannedStep, ManagedEngineTools } from "./managedEngineBuildPlan.js";
import { runOwnedStep, type OutputTail, type SpawnProcess } from "./managedEngineProcess.js";
import { ownedDirectory } from "./managedOllamaPaths.js";
import { sealOmlxTree } from "./managedOmlxTree.js";
import { sha256File } from "./managedEngineFileHash.js";

export function llmsterSteps(revision: ManagedEngineRevision, root: string, tools: ManagedEngineTools): PlannedStep[] {
  if (!revision.artifact?.sha512 || revision.commit !== `sha512-${revision.artifact.sha512}` || !/^https:\/\/llmster\.lmstudio\.ai\/download\/[0-9.-]+-darwin-arm64\.full\.tar\.gz$/u.test(revision.artifact.url)) throw new Error("Official llmster artifact identity is missing or invalid.");
  return [{ label: "Download official full package, verify SHA512 and safely inventory archive (1 GiB / 6 GiB / 100000 entries)", argv: [tools.python3 ?? "python3", "<bounded official archive adapter>", revision.artifact.url, revision.artifact.sha512], cwd: root, network: true },
    { label: "Private public bootstrap; retain full distribution, Nomic model and HOME; initialize private daemon and seal generated code", argv: ["<private full distribution>/llmster", "bootstrap"], cwd: root, network: false }];
}

// Standard archive format only; no proprietary implementation is inspected or transformed.
export const LLMSTER_EXTRACT = String.raw`
import sys,urllib.request,hashlib,tarfile,pathlib,posixpath,json
url,digest,out=sys.argv[1:]; root=pathlib.Path(out); archive=root.parent/'download.tar.gz'
class NoRedirect(urllib.request.HTTPRedirectHandler):
 def redirect_request(self,*args): raise RuntimeError('Artifact redirects refused')
h=hashlib.sha512(); size=0
request=urllib.request.Request(url,headers={'User-Agent':'Orvlet/managed-engine-installer'})
with urllib.request.build_opener(NoRedirect).open(request,timeout=30) as response,archive.open('xb') as target:
 while True:
  b=response.read(1024*1024)
  if not b:break
  size+=len(b)
  if size>1024**3:raise RuntimeError('Artifact exceeds 1 GiB')
  h.update(b);target.write(b)
if h.hexdigest()!=digest:raise RuntimeError('Artifact SHA512 mismatch')
root.mkdir(); entries=[]; seen=set(); expanded=0; links=[]
with tarfile.open(archive,'r|gz') as tf:
 for m in tf:
  name=m.name.rstrip('/'); parts=name.split('/')
  if not name or name.startswith('/') or any(p in ('','.','..') for p in parts) or name in seen:raise RuntimeError('Unsafe archive path')
  seen.add(name);expanded+=m.size
  if len(seen)>100000 or expanded>6*1024**3:raise RuntimeError('Archive exceeds bounds')
  p=root/name
  if any(a.is_symlink() for a in p.parents):raise RuntimeError('Linked archive parent')
  if m.isdir():p.mkdir(parents=True,exist_ok=True);entries.append({'path':name,'kind':'directory'});continue
  p.parent.mkdir(parents=True,exist_ok=True)
  if m.issym():
   dest=posixpath.normpath(posixpath.join(posixpath.dirname(name),m.linkname))
   if m.linkname.startswith('/') or dest.startswith('../') or dest== '..':raise RuntimeError('External link')
   links.append((p,m.linkname,dest));entries.append({'path':name,'kind':'link','target':m.linkname});continue
  if not m.isfile():raise RuntimeError('Special archive entry')
  sha=hashlib.sha256()
  with tf.extractfile(m) as source,p.open('xb') as target:
   while True:
    b=source.read(1024*1024)
    if not b:break
    sha.update(b);target.write(b)
  p.chmod(m.mode&0o755);entries.append({'path':name,'kind':'file','sha256':sha.hexdigest()})
for p,target,dest in links:
 if dest not in seen or p.exists():raise RuntimeError('Ambiguous link')
 p.symlink_to(target)
(root.parent/'archive-inventory.json').write_text(json.dumps(entries))
archive.unlink()
`;
export async function buildLlmster(options: {
  recipe: ManagedEngineRecipe; revision: ManagedEngineRevision; buildDirectory: string;
  steps: readonly PlannedStep[]; tail: OutputTail; signal: AbortSignal; spawnProcess?: SpawnProcess;
  onStep(step: PlannedStep, index: number, count: number): void;
}): Promise<ManagedEngineBuild> {
  const { recipe, revision, buildDirectory: root } = options;
  const retained = join(dirname(root), "data", randomUUID());
  await ownedDirectory(join(dirname(root), "data"));
  await mkdir(retained, { mode: 0o700 });
  const home = join(retained, "home"); await mkdir(home, { mode: 0o700 });
  const distribution = join(retained, "distribution");
  const env = { HOME: home, PATH: "/usr/bin:/bin", TMPDIR: home, LANG: "en_US.UTF-8" };
  const run = async (argv: readonly string[]) => {
    const result = await runOwnedStep(argv, { cwd: root, env, tail: options.tail, signal: options.signal, spawnProcess: options.spawnProcess });
    if (result.exit.code !== 0) throw new Error(`llmster preparation failed (${result.exit.description}); private data retained.`);
    return result.output;
  };
  options.onStep(options.steps[0]!, 0, 2);
  await run([options.steps[0]!.argv[0]!, "-I", "-c", LLMSTER_EXTRACT, revision.artifact!.url, revision.artifact!.sha512!, distribution]);
  options.onStep(options.steps[1]!, 1, 2);
  // Bootstrap cannot contact upstream, spawn another process or write outside its fresh HOME.
  const profile = llmsterBootstrapProfile(home, distribution, root);
  await run(["/usr/bin/sandbox-exec", "-p", profile, join(distribution, "llmster"), "bootstrap"]);
  const location = join(home, ".lmstudio", ".internal", "llmster-install-location.json");
  const info = await lstat(location);
  if (!info.isFile() || info.nlink !== 1 || info.size > 8192) throw new Error("Invalid public llmster install location.");
  const installed = join(home, ".lmstudio", "llmster", revision.tag);
  const record: unknown = JSON.parse(await readFile(location, "utf8"));
  if (!record || typeof record !== "object" || !("path" in record) || record.path !== join(installed, "llmster") || !("cwd" in record) || record.cwd !== installed || !("argv" in record) || !Array.isArray(record.argv) || record.argv.length) throw new Error("Public bootstrap installed an unexpected direct command.");
  // Public first-run initialization migrates bundled models into retained HOME before sealing.
  const initialization = await initializeLlmster({ code: installed, home, profile, env, signal: options.signal, tail: options.tail, spawnProcess: options.spawnProcess });
  await assertNoLlmsterWeights(installed);
  await rename(installed, join(root, "code"));
  const executablePath = join(root, "code", "llmster");
  const output = await run(["/usr/bin/sandbox-exec", "-p", profile, executablePath, "version"]);
  const version = /\b\d+\.\d+\.\d+(?:\+\d+)?\b/u.exec(output)?.[0];
  if (!version) throw new Error("llmster did not report its independent daemon version.");
  await writeFile(join(retained, "provenance.json"), JSON.stringify({ revision, daemonVersion: version, home, initialization }) + "\n", { flag: "wx", mode: 0o600 });
  return { revision: revision.commit, tag: revision.tag, artifact: revision.artifact, recipeVersion: recipe.recipeVersion,
    installPath: root, executablePath, executableSha256: await sha256File(executablePath), treeSha256: await sealOmlxTree(root),
    llmsterHome: home, daemonVersion: version, sourceUrl: recipe.sourceUrl, builtAt: new Date().toISOString(), buildDevices: [] };
}

export async function assertNoLlmsterWeights(root: string): Promise<void> {
  const { readdir } = await import("node:fs/promises");
  for (const item of await readdir(root, { withFileTypes: true })) {
    if (item.name === "distutils-precedence.pth" && item.isFile() && (await lstat(join(root, item.name))).size <= 4096
      && (await readFile(join(root, item.name), "utf8")).trim() === "import os; var = 'SETUPTOOLS_USE_DISTUTILS'; enabled = os.environ.get(var, 'local') == 'local'; enabled and __import__('_distutils_hack').add_shim();") continue;
    if (/\.(?:gguf|safetensors|onnx|pt|pth)$/iu.test(item.name)) throw new Error("Model data in daemon code was preserved; removal is refused.");
    if (item.isDirectory()) await assertNoLlmsterWeights(join(root, item.name));
  }
}

/** Failed attempts are retained wholesale, so retry frees the revision slot without deleting data. */
export async function retainFailedLlmsterBuild(root: string): Promise<void> {
  const parent = join(dirname(root), "data");
  await ownedDirectory(parent);
  const attempt = join(parent, randomUUID());
  await mkdir(attempt, { mode: 0o700 });
  await rename(root, join(attempt, "failed-build"));
}

/** Mirrors the parent public-interface probe: private reads/writes, no network or child bootstrap. */
export function llmsterBootstrapProfile(home: string, distribution: string, code: string): string {
  return `(version 1)(allow default)(deny network*)(deny signal)(deny process-fork)(deny process-info*)(allow process-info* (target self))${llmsterPrivateReads([distribution, code, home])}(deny file-write*)(allow file-write* (subpath ${JSON.stringify(home)}))(allow file-write* (literal "/dev/null"))`;
}

export function llmsterPrivateReads(paths: readonly string[]): string {
  const ancestors = new Set<string>();
  for (const path of paths) for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) ancestors.add(parent);
  const literal = (p: string) => `(literal ${JSON.stringify(p)})`;
  return `(deny file-read* (subpath ${JSON.stringify(homedir())}))(allow file-read* ${paths.map(p => `(subpath ${JSON.stringify(p)})`).join(" ")})(allow file-read-metadata ${[...ancestors].map(literal).join(" ")})`;
}
