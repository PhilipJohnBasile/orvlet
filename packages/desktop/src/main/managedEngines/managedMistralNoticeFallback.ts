import { MISTRAL_STANDARD_LICENSES } from "./managedMistralLicenseTexts.js";

/** Original registry evidence stays in the durable notice text, never only the disposable cache. */
export const MISTRAL_NOTICE_FALLBACK = String.raw`
STANDARD_LICENSES = ${JSON.stringify(MISTRAL_STANDARD_LICENSES)}
fallbacks = []
def selected_standard(declaration):
    if not isinstance(declaration,str): return None
    normalized=declaration.strip()
    legacy=normalized in ('MIT/Apache-2.0','Apache-2.0/MIT','MIT / Apache-2.0','Apache-2.0 / MIT')
    if legacy: normalized=normalized.replace('/',' OR ')
    parts=re.split(r'\s+OR\s+',normalized)
    known={'MIT','Apache-2.0','Zlib','LGPL-2.1-or-later'}
    if not parts or any(part.strip() not in known for part in parts): return None
    choices=[part.strip() for part in parts]
    selected=next((name for name in ('MIT','Apache-2.0') if name in choices),None)
    return (selected,' OR '.join(choices),legacy) if selected else None
def validate_registry_source(data,expected):
    name,version,checksum=expected
    if hashlib.sha256(data).hexdigest()!=checksum: raise RuntimeError('Registry source checksum mismatch')
    prefix=name+'-'+version
    count=0; size=0; paths=set()
    with tarfile.open(fileobj=io.BytesIO(data),mode='r|gz') as archive:
        for entry in archive:
            count+=1; size+=entry.size
            parts=pathlib.PurePosixPath(entry.name).parts
            if count>100000 or size>1024**3 or entry.size<0: raise RuntimeError('Registry evidence archive exceeds limits')
            path='/'.join(parts)
            if not parts or parts[0]!=prefix or entry.name.rstrip('/')!=path or entry.name.startswith('/') or '\\' in entry.name or any(ord(c)<32 or ord(c)==127 for c in entry.name) or any(p in ('.','..') for p in parts) or path in paths or not (entry.isfile() or entry.isdir()): raise RuntimeError('Unsafe registry source evidence archive')
            if entry.isfile() and (len(parts)<2 or entry.name.endswith('/')): raise RuntimeError('Invalid registry source file path')
            paths.add(path)

def retain_declared_source(label,data,expected):
    if not expected: return False
    validate_registry_source(data,expected)
    name,version,checksum=expected
    prefix=name+'-'+version
    manifest=None; inline=[]; copyright_found=False; source_licenses=[]
    with tarfile.open(fileobj=io.BytesIO(data),mode='r|gz') as archive:
        for entry in archive:
            path='/'.join(pathlib.PurePosixPath(entry.name).parts)
            if not entry.isfile(): continue
            if entry.size>4*1024**2: continue
            body=archive.extractfile(entry).read()
            if path==prefix+'/Cargo.toml': manifest=tomllib.loads(body.decode())
            try: text=body.decode('utf8')
            except UnicodeDecodeError: continue
            source_licenses.extend(re.findall(r'(?im)^\s*(?://[!/]?|#|/\*|\*|<!--)?\s*SPDX-License-Identifier:\s*([^\r\n*<]+)',text))
            lines=text.splitlines(keepends=True)
            # Readability is bounded; the full original compressed archive preserves every byte.
            selected=[i for i,line in enumerate(lines[:2048]) if re.search(r'(?i)copyright|SPDX-|licensed under',line)]
            if selected:
                if re.search(r'(?im)^.{0,24}(?:SPDX-FileCopyrightText:|Copyright\s*(?:\(c\)|©)?\s*\d{4})',text): copyright_found=True
                indexes=set()
                for index in selected:
                    indexes.update(range(max(0,index-2),min(len(lines),index+7)))
                inline.append((entry.name,''.join(lines[i] for i in sorted(indexes)).encode()))
    package=manifest.get('package',{}) if manifest else {}
    if package.get('name')!=name or package.get('version')!=version: raise RuntimeError('Registry package identity mismatch')
    if 'license-file' in package or 'license_file' in package: return False
    branch=selected_standard(package.get('license'))
    if not branch: return False
    selected,normalized,legacy=branch
    for source_license in source_licenses:
        source_branch=selected_standard(source_license.strip().rstrip('/').strip())
        if not source_branch or selected not in source_branch[1].split(' OR '): raise RuntimeError('Source SPDX terms do not admit the selected declaration branch')
    standard=STANDARD_LICENSES[selected]
    license_bytes=standard['text'].encode()
    if hashlib.sha256(license_bytes).hexdigest()!=standard['sha256']: raise RuntimeError('Standard license template integrity mismatch')
    for member,body in inline: keep(label+'/inline/'+member,body)
    keep('standard-license/'+selected+' (template, not a crate copyright notice)',license_bytes)
    record={'package':name,'version':version,'archiveSha256':checksum,'rawDeclaration':package['license'],
            'normalizedDeclaration':normalized,'legacySlash':legacy,'selectedLicense':selected,
            'standardLicenseSource':standard['sourceUrl'],'standardLicenseSha256':standard['sha256'],
            'copyrightEvidence':'original-notice-found' if copyright_found else 'not-found-in-bounded-source-scan',
            'attributionReferences':'original references preserved, not independently resolved',
            'holderIdentity':'original wording retained; no holder or date inferred',
            'originalArchiveEncoding':'base64','originalArchiveBytes':len(data)}
    keep(label+'/SOURCE-EVIDENCE.json',json.dumps(record,indent=2).encode())
    if ((len(data)+2)//3)*4>4*1024**2: raise RuntimeError('Original source archive exceeds fallback retention limit')
    keep(label+'/ORIGINAL-CRATE.base64',base64.b64encode(data))
    fallbacks.append(record)
    return True
`;
