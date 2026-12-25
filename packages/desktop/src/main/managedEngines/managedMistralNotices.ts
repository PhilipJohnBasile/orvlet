/** Source evidence for the binary-only release; no Rust build or owner package cache is used. */
import { MISTRAL_NOTICE_FALLBACK } from "./managedMistralNoticeFallback.js";
export const MISTRAL_NOTICE_COLLECTOR = String.raw`
import base64, hashlib, io, json, pathlib, re, sys, tarfile, tomllib, urllib.request, urllib.error
assert (3,11)<=sys.version_info[:2]<(3,14), "License collection requires existing Python 3.11 through 3.13"
class SourceRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, url):
        if not url.startswith(('https://static.crates.io/','https://codeload.github.com/')): raise RuntimeError('Unreviewed dependency redirect')
        return super().redirect_request(req,fp,code,msg,headers,url)
opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),SourceRedirect())
root = pathlib.Path.cwd()
limit = 32 * 1024**2
collected = bytearray()
receipts = []
gaps = []
downloaded = 0
cache = root/"tmp/notice-cache"
cache.mkdir(parents=True,exist_ok=True)
def keep(name, data):
    global collected
    heading=('\n----- '+name+' -----\n').encode()
    if len(data) > 4*1024**2 or len(collected)+len(heading)+len(data)>limit: raise RuntimeError('Dependency notice retention limit exceeded')
    collected.extend(heading+data)
def get(url, expected=None):
    global downloaded
    cached=cache/hashlib.sha256(url.encode()).hexdigest()
    if cached.exists():
        data=cached.read_bytes()
    else:
        req=urllib.request.Request(url,headers={'User-Agent':'Orvlet-managed-mistralrs-notices'})
        with opener.open(req,timeout=60) as response:
            if not response.url.startswith(('https://static.crates.io/','https://codeload.github.com/')): raise RuntimeError('Unexpected dependency source redirect')
            data=response.read(128*1024**2+1)
    if len(data)>128*1024**2: raise RuntimeError('Dependency source exceeds download limit')
    downloaded+=len(data)
    if downloaded>1024**3: raise RuntimeError('Dependency download budget exceeded')
    digest=hashlib.sha256(data).hexdigest()
    if expected and digest!=expected: raise RuntimeError('Locked dependency checksum mismatch')
    cached.write_bytes(data)
    receipts.append({'url':url,'sha256':digest})
    return data
${MISTRAL_NOTICE_FALLBACK}
def notices(label, data, require=True, identity=None):
    if identity: validate_registry_source(data,identity)
    count=0; size=0; found=0; manifest=None; vcs=None
    # Read archive members without extracting anything or executing package build scripts.
    with tarfile.open(fileobj=io.BytesIO(data),mode='r|gz') as archive:
        for entry in archive:
            count+=1; size+=entry.size
            if count>100000 or size>1024**3: raise RuntimeError('Dependency archive exceeds inspection limits')
            parts=pathlib.PurePosixPath(entry.name).parts
            if entry.name.startswith('/') or '..' in parts: raise RuntimeError('Unsafe dependency archive path')
            base=parts[-1] if parts else ''
            if entry.isfile() and (re.match(r'(?i)^(licen[cs]e|copying|copyright|notice|unlicense|authors)([._-].*)?$',base) or base in ('Cargo.toml','Cargo.toml.orig','.cargo_vcs_info.json') or any(p.lower() in ('licenses','licences') for p in parts[:-1]) or (manifest and '/'.join(parts[1:])==manifest.get('package',{}).get('license-file'))):
                if entry.size>4*1024**2: raise RuntimeError('Oversized dependency notice')
                body=archive.extractfile(entry).read()
                keep(label+'/'+entry.name,body)
                if base=='Cargo.toml' and len(parts)==2: manifest=tomllib.loads(body.decode())
                elif base=='.cargo_vcs_info.json' and len(parts)==2: vcs=json.loads(body)
                elif base not in ('Cargo.toml','Cargo.toml.orig','.cargo_vcs_info.json') and not re.match(r'(?i)^authors([._-].*)?$',base): found+=1
    package_manifest=manifest.get('package',{}) if manifest else {}
    if identity and (package_manifest.get('name'),package_manifest.get('version'))!=identity[:2]: raise RuntimeError('Registry package identity mismatch')
    license_file=package_manifest.get('license-file',package_manifest.get('license_file'))
    if license_file is not None:
        recovered=False
        if isinstance(license_file,str) and license_file and not license_file.startswith('/') and '\\' not in license_file and '..' not in pathlib.PurePosixPath(license_file).parts:
            with tarfile.open(fileobj=io.BytesIO(data),mode='r|gz') as archive:
                for entry in archive:
                    if entry.isfile() and '/'.join(pathlib.PurePosixPath(entry.name).parts[1:])==license_file:
                        if entry.size<1 or entry.size>4*1024**2: raise RuntimeError('Empty or oversized declared license file')
                        keep(label+'/'+entry.name,archive.extractfile(entry).read()); recovered=True; found+=1; break
        if not recovered:
            gaps.append('Declared license-file could not be recovered for '+label)
            return
    if require and not found:
        if retain_declared_source(label,data,identity): return
        repo=manifest.get('package',{}).get('repository','') if manifest else ''
        commit=vcs.get('git',{}).get('sha1','') if vcs else ''
        match=re.fullmatch(r'https://github.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?/?',repo)
        if not match or not re.fullmatch(r'[a-f0-9]{40}',commit):
            gaps.append('No pinned license source for dependency '+label)
            return
        try: notices(label+' upstream@'+commit,get('https://codeload.github.com/'+match[1]+'/tar.gz/'+commit))
        except urllib.error.HTTPError as error:
            gaps.append('Pinned upstream license source unavailable for '+label+' (HTTP '+str(error.code)+')')
lock=tomllib.loads((root/'src/Cargo.lock').read_text())
packages=lock['package']
if not 1<=len(packages)<=2000: raise RuntimeError('Unexpected Cargo lock size')
keep('source/Cargo.lock',(root/'src/Cargo.lock').read_bytes())
git_sources=set()
for package in packages:
    source=package.get('source')
    if not source: continue
    if source=='registry+https://github.com/rust-lang/crates.io-index':
        name=package['name']; version=package['version']; digest=package.get('checksum','')
        if not re.fullmatch(r'[A-Za-z0-9_-]+',name) or not re.fullmatch(r'[A-Za-z0-9.+_-]+',version) or not re.fullmatch(r'[a-f0-9]{64}',digest): raise RuntimeError('Invalid locked crate identity')
        notices(name+'-'+version,get('https://static.crates.io/crates/'+name+'/'+name+'-'+version+'.crate',digest),identity=(name,version,digest))
    elif source.startswith('git+https://github.com/'):
        match=re.fullmatch(r'git\+https://github.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)(?:\?[^#]*)?#([a-f0-9]{40})',source)
        if not match: raise RuntimeError('Unreviewable Git dependency identity')
        git_sources.add((match[1].removesuffix('.git'),match[2]))
    else: raise RuntimeError('Unreviewed dependency registry')
for repo,commit in sorted(git_sources):
    notices(repo+'@'+commit,get('https://codeload.github.com/'+repo+'/tar.gz/'+commit))
binary=(root/'bin/mistralrs').read_bytes()
compilers=set(re.findall(rb'/rustc/([a-f0-9]{40})/',binary))
if len(compilers)!=1: raise RuntimeError('Cannot identify the release Rust compiler source for license retention')
compiler=compilers.pop().decode()
rust_source=get('https://codeload.github.com/rust-lang/rust/tar.gz/'+compiler)
notices('rust@'+compiler,rust_source)
with tarfile.open(fileobj=io.BytesIO(rust_source),mode='r|gz') as rust_archive:
    std_locks=[entry for entry in rust_archive if entry.isfile() and entry.name.endswith('/library/Cargo.lock')]
if len(std_locks)!=1:
    gaps.append('Rust standard-library dependency lock evidence is unavailable')
else:
    with tarfile.open(fileobj=io.BytesIO(rust_source),mode='r|gz') as rust_archive:
        for entry in rust_archive:
            if entry.name!=std_locks[0].name: continue
            if entry.size>4*1024**2: raise RuntimeError('Rust standard library lock exceeds limit')
            std_lock=rust_archive.extractfile(entry).read(); keep('rust/library/Cargo.lock',std_lock)
            for package in tomllib.loads(std_lock.decode())['package']:
                source=package.get('source')
                if source=='registry+https://github.com/rust-lang/crates.io-index':
                    name=package['name']; version=package['version']; digest=package.get('checksum','')
                    if not re.fullmatch(r'[A-Za-z0-9_-]+',name) or not re.fullmatch(r'[A-Za-z0-9.+_-]+',version) or not re.fullmatch(r'[a-f0-9]{64}',digest): raise RuntimeError('Invalid Rust standard library crate identity')
                    notices('rust-std/'+name+'-'+version,get('https://static.crates.io/crates/'+name+'/'+name+'-'+version+'.crate',digest),identity=(name,version,digest))
                elif source: gaps.append('Unreviewed Rust standard-library dependency source '+source)
            break
(root/'DEPENDENCY-NOTICES.txt').write_bytes(collected)
(root/'dependency-sources.json').write_text(json.dumps({'version':1,'packages':len(packages),'rustCommit':compiler,'sources':receipts,'gaps':gaps,'fallbacks':fallbacks},indent=2)+'\n')
if gaps: raise RuntimeError('Dependency license review incomplete: '+'; '.join(gaps))
print('Retained dependency source evidence:',len(receipts),'archives;',len(collected),'notice bytes')
`;
