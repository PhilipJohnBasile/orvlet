import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MISTRAL_NOTICE_COLLECTOR } from "../packages/desktop/src/main/managedEngines/managedMistralNotices.ts";
import { finishMistral } from "../packages/desktop/src/main/managedEngines/managedMistralRecipe.ts";
import { retainOllamaNotices } from "../packages/desktop/src/main/managedEngines/managedOllamaNotices.ts";
import { removeOmlxTree } from "../packages/desktop/src/main/managedEngines/managedOmlxTree.ts";

const PYTHON = "python3.12";
const fixture = String.raw`
import io,tarfile,gzip,pathlib,hashlib,json
root=pathlib.Path.cwd()
def archive(files):
    result=io.BytesIO()
    with tarfile.open(fileobj=result,mode='w:gz') as t:
        for name,data in (files.items() if isinstance(files,dict) else files):
            item=tarfile.TarInfo(name);item.size=len(data);t.addfile(item,io.BytesIO(data))
    return result.getvalue()
crate=archive({'example-1.0.0/Cargo.toml': b'[package]\nname="example"\nversion="1.0.0"\nlicense="MIT"\n',
               'example-1.0.0/src/lib.rs': b'// Copyright 2020 Original Holder.\n// SPDX-License-Identifier: MIT\n',
               'example-1.0.0/AUTHORS': b'Original supplied attribution, not inferred from Cargo authors.\n'})
(root/'expected.crate').write_bytes(crate)
(root/'src').mkdir();(root/'bin').mkdir();(root/'tmp/notice-cache').mkdir(parents=True)
(root/'bin/mistralrs').write_bytes(b'/rustc/'+b'a'*40+b'/')
(root/'src/Cargo.lock').write_text('version=4\n[[package]]\nname="example"\nversion="1.0.0"\nsource="registry+https://github.com/rust-lang/crates.io-index"\nchecksum="'+hashlib.sha256(crate).hexdigest()+'"\n')
rust=archive({'rust-source/LICENSE':b'INERT fixture Rust notice, not upstream qualification',
              'rust-source/library/Cargo.lock':b'version=4\npackage=[]\n'})
for url,data in [('https://static.crates.io/crates/example/example-1.0.0.crate',crate),
                 ('https://codeload.github.com/rust-lang/rust/tar.gz/'+'a'*40,rust)]:
    (root/'tmp/notice-cache'/hashlib.sha256(url.encode()).hexdigest()).write_bytes(data)
`;

test("checksum-pinned registry source without a standalone LICENSE retains inline and AUTHORS evidence", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mistral-notice-source-")));
  try {
    execFileSync(PYTHON, ["-I", "-c", fixture + "\n" + MISTRAL_NOTICE_COLLECTOR], { cwd: root, timeout: 30_000 });
    const evidence = JSON.parse(await readFile(join(root, "dependency-sources.json"), "utf8"));
    assert.deepEqual(evidence.gaps, []);
    const text = await readFile(join(root, "DEPENDENCY-NOTICES.txt"), "utf8");
    assert.match(text, /Copyright 2020 Original Holder/u);
    assert.match(text, /Original supplied attribution/u);
    const encoded = (await readFile(join(root, "expected.crate"))).toString("base64");
    assert.ok(text.includes(encoded), "The exact original source archive must survive beyond its temporary cache");
    assert.equal(evidence.fallbacks[0].selectedLicense, "MIT");
    assert.equal(evidence.fallbacks[0].copyrightEvidence, "original-notice-found");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("declaration fallback rejects unsafe, mismatched, missing-file and contradictory evidence", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mistral-notice-admission-")));
  try {
    const prefix = MISTRAL_NOTICE_COLLECTOR.split("\nlock=tomllib")[0]!;
    execFileSync(PYTHON, ["-I", "-c", fixture + "\n" + prefix + String.raw`
def refused(run):
    try: run()
    except RuntimeError: return
    raise AssertionError('Unsafe evidence was accepted')
for declaration in ['MIT AND Apache-2.0','MIT WITH Exception','MIT OR LicenseRef-Private','MIT/Apache-2.0 OR Zlib','MPL-2.0']:
    assert selected_standard(declaration) is None
assert selected_standard('MIT/Apache-2.0') == ('MIT','MIT OR Apache-2.0',True)
assert selected_standard('Apache-2.0') == ('Apache-2.0','Apache-2.0',False)
refused(lambda: retain_declared_source('example',crate,('example','1.0.0','0'*64)))
def check(files):
    data=archive(files)
    return retain_declared_source('example',data,('example','1.0.0',hashlib.sha256(data).hexdigest()))
manifest=b'[package]\nname="example"\nversion="1.0.0"\nlicense="MIT"\n'
assert check({'example-1.0.0/Cargo.toml':manifest})
assert fallbacks[-1]['copyrightEvidence']=='not-found-in-bounded-source-scan'
refused(lambda: check({'example-1.0.0/Cargo.toml':manifest,'example-1.0.0/../outside':b'x'}))
refused(lambda: check({'example-1.0.0/Cargo.toml':manifest,'example-1.0.0//name':b'x'}))
refused(lambda: check([('example-1.0.0/Cargo.toml',manifest),('example-1.0.0/Cargo.toml',manifest)]))
refused(lambda: check({'example-1.0.0/Cargo.toml':manifest.replace(b'"example"',b'"other"')}))
refused(lambda: check({'example-1.0.0/Cargo.toml':manifest,'example-1.0.0/lib.rs':b'// SPDX-License-Identifier: Apache-2.0\n'}))
missing=archive({'example-1.0.0/Cargo.toml':manifest+b'license-file="missing.txt"\n'})
notices('missing-file',missing,identity=('example','1.0.0',hashlib.sha256(missing).hexdigest()))
assert any('Declared license-file' in item for item in gaps)
recovered=archive({'example-1.0.0/terms.txt':b'Original custom license terms',
                   'example-1.0.0/Cargo.toml':manifest+b'license-file="terms.txt"\n'})
before=len(gaps)
notices('recovered-file',recovered,identity=('example','1.0.0',hashlib.sha256(recovered).hexdigest()))
assert len(gaps)==before
saved=STANDARD_LICENSES['MIT']['sha256'];STANDARD_LICENSES['MIT']['sha256']='0'*64
refused(lambda: retain_declared_source('example',crate,('example','1.0.0',hashlib.sha256(crate).hexdigest())))
STANDARD_LICENSES['MIT']['sha256']=saved
print('PASS unsafe and contradictory registry evidence refused')
`], { cwd: root, timeout: 30_000 });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("conventional LICENSE cannot bypass registry structural admission", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mistral-notice-conventional-")));
  try {
    const prefix = MISTRAL_NOTICE_COLLECTOR.split("\nlock=tomllib")[0]!;
    execFileSync(PYTHON, ["-I", "-c", fixture + "\n" + prefix + String.raw`
manifest=b'[package]\nname="example"\nversion="1.0.0"\nlicense="MIT"\n'
valid=[('example-1.0.0/Cargo.toml',manifest),('example-1.0.0/LICENSE',b'Original notice')]
def conventional(data):
    notices('conventional',data,identity=('example','1.0.0',hashlib.sha256(data).hexdigest()))
def refused(data):
    try: conventional(data)
    except RuntimeError: return
    raise AssertionError('Conventional notice bypassed registry admission')
conventional(archive(valid))
refused(archive([(name.replace('example-1.0.0/','wrong-root/'),body) for name,body in valid]))
refused(archive(valid+[valid[-1]]))
refused(archive(valid+[('example-1.0.0//extra',b'x')]))
for kind in [tarfile.SYMTYPE,tarfile.LNKTYPE,tarfile.FIFOTYPE]:
    output=io.BytesIO()
    with tarfile.open(fileobj=output,mode='w:gz') as archive_file:
        for name,body in valid:
            item=tarfile.TarInfo(name);item.size=len(body);archive_file.addfile(item,io.BytesIO(body))
        item=tarfile.TarInfo('example-1.0.0/linked');item.type=kind;item.linkname='LICENSE';archive_file.addfile(item)
    refused(output.getvalue())
print('PASS conventional notices retain strict registry admission')
`], { cwd: root, timeout: 30_000 });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("large collected evidence survives finalization and sealed removal; generic recipe limits stay bounded", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mistral-notice-retention-")));
  try {
    const build = join(root, "mistralrs", "build");
    await mkdir(join(build, "src"), { recursive: true }); await mkdir(join(build, "bin"));
    await writeFile(join(build, "src", "LICENSE"), "INERT source notice");
    const executable = join(build, "bin", "mistralrs");
    await writeFile(executable, "INERT executable; never run"); await chmod(executable, 0o700);
    const marker = "ORIGINAL-ARCHIVE-" + Buffer.from("exact original bytes").toString("base64");
    const notices = "x".repeat(2 * 1024 ** 2 + 1) + marker;
    await writeFile(join(build, "DEPENDENCY-NOTICES.txt"), notices);
    await writeFile(join(build, "dependency-sources.json"), JSON.stringify({ version: 1, sources: [{ url: "fixture" }], gaps: [] }));
    await mkdir(join(build, "legacy")); await writeFile(join(build, "legacy", "NOTICE"), notices);
    await assert.rejects(retainOllamaNotices(build, "a".repeat(40), "legacy"), /file limit/u);
    await rm(join(build, "legacy"), { recursive: true });
    const treeSha256 = await finishMistral(build, "a".repeat(40));
    const directory = join(root, "mistralrs", "licenses");
    const files = await readdir(directory); assert.equal(files.length, 1);
    const retained = await readFile(join(directory, files[0]!));
    assert.ok(retained.includes(Buffer.from(notices)));
    await removeOmlxTree({ revision: "a".repeat(40), tag: "fixture", recipeVersion: 1, installPath: build,
      executablePath: executable, executableSha256: createHash("sha256").update("INERT executable; never run").digest("hex"),
      treeSha256, sourceUrl: "https://example.invalid/source", builtAt: new Date().toISOString(), buildDevices: [] });
    assert.deepEqual(await readFile(join(directory, files[0]!)), retained);
  } finally { await rm(root, { recursive: true, force: true }); }
});
