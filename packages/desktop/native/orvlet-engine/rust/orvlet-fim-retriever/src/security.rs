// SPDX-License-Identifier: Apache-2.0
// Security, path/content bounds, language detection, and sentinel neutralization.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use unicode_normalization::UnicodeNormalization;

pub const FIRST_SPECIAL_ID: u32 = 248_044;
pub const TOK_FIM_PREFIX: u32 = 248_060;
pub const TOK_FIM_MIDDLE: u32 = 248_061;
pub const TOK_FIM_SUFFIX: u32 = 248_062;
pub const TOK_REPO_NAME: u32 = 248_064;
pub const TOK_FILE_SEP: u32 = 248_065;
pub const QWEN3_VOCAB_SIZE: u32 = 248_320;

pub const QWEN25_VOCAB_SIZE: u32 = 151_936;
pub const QWEN25_FIRST_SPECIAL_ID: u32 = 151_643;
pub const QWEN25_TOK_FIM_PREFIX: u32 = 151_659;
pub const QWEN25_TOK_FIM_MIDDLE: u32 = 151_660;
pub const QWEN25_TOK_FIM_SUFFIX: u32 = 151_661;
pub const QWEN25_TOK_REPO_NAME: u32 = 151_663;
pub const QWEN25_TOK_FILE_SEP: u32 = 151_664;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum FimTokenizerDialect {
    #[default]
    #[serde(rename = "qwen3_wisp_2_0", alias = "wisp_2_0", alias = "qwen3")]
    Qwen3Wisp20,
    #[serde(rename = "qwen25_coder", alias = "wisp_2_1", alias = "qwen2_5_coder")]
    Qwen25Coder,
}

impl FimTokenizerDialect {
    pub const fn as_str(self) -> &'static str {
        match self { Self::Qwen3Wisp20 => "qwen3_wisp_2_0", Self::Qwen25Coder => "qwen25_coder" }
    }
    pub const fn first_special_id(self) -> u32 {
        match self { Self::Qwen3Wisp20 => FIRST_SPECIAL_ID, Self::Qwen25Coder => QWEN25_FIRST_SPECIAL_ID }
    }
    pub const fn vocab_size(self) -> u32 {
        match self { Self::Qwen3Wisp20 => QWEN3_VOCAB_SIZE, Self::Qwen25Coder => QWEN25_VOCAB_SIZE }
    }
    pub const fn tok_fim_prefix(self) -> u32 {
        match self { Self::Qwen3Wisp20 => TOK_FIM_PREFIX, Self::Qwen25Coder => QWEN25_TOK_FIM_PREFIX }
    }
    pub const fn tok_fim_middle(self) -> u32 {
        match self { Self::Qwen3Wisp20 => TOK_FIM_MIDDLE, Self::Qwen25Coder => QWEN25_TOK_FIM_MIDDLE }
    }
    pub const fn tok_fim_suffix(self) -> u32 {
        match self { Self::Qwen3Wisp20 => TOK_FIM_SUFFIX, Self::Qwen25Coder => QWEN25_TOK_FIM_SUFFIX }
    }
    pub const fn tok_repo_name(self) -> u32 {
        match self { Self::Qwen3Wisp20 => TOK_REPO_NAME, Self::Qwen25Coder => QWEN25_TOK_REPO_NAME }
    }
    pub const fn tok_file_sep(self) -> u32 {
        match self { Self::Qwen3Wisp20 => TOK_FILE_SEP, Self::Qwen25Coder => QWEN25_TOK_FILE_SEP }
    }
}

pub const MAX_FILE_BYTES: usize = 256 * 1024;
pub const MAX_LINE_CHARS: usize = 2000;
pub const MAX_AST_NODES_PER_FILE: usize = 50_000;

pub const ALLOWED_CALLGRAPH_GRAMMARS: &[&str] = &[
    "python", "javascript", "typescript", "tsx", "go", "rust", "c", "cpp", "java", "swift",
];

pub static SKIP_DIRS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    HashSet::from([
        ".git", ".hg", ".svn", "node_modules", "vendor", "third_party", "dist", "build", "target",
        "__pycache__", ".venv", "venv", "pods", "deriveddata", ".next", ".nuxt", ".cache",
        ".pytest_cache", ".mypy_cache",
    ])
});

pub static GENERIC_METHOD_STOPLIST: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    HashSet::from([
        "get", "set", "put", "del", "pop", "add", "sub", "mul", "div", "len", "new", "run",
        "map", "fmt", "log", "init", "main", "open", "read", "send", "recv", "push", "peek",
        "next", "prev", "iter", "keys", "vals", "size", "copy", "free", "drop", "wait", "stop",
        "load", "save", "dump", "call", "bind", "find", "sort", "join", "trim", "name", "type",
        "from", "into", "self", "super", "this", "print", "println", "printf", "sprintf",
        "format", "append", "extend", "insert", "remove", "delete", "update", "values", "items",
        "clone", "close", "flush", "write", "start", "reset", "clear", "count", "index", "slice",
        "split", "strip", "lower", "upper", "match", "check", "parse", "build", "apply", "value",
        "error", "panic", "assert", "expect", "unwrap", "filter", "reduce", "foreach",
        "tostring", "equals", "hashcode", "length", "string", "encode", "decode", "render",
        "handle", "create", "result", "return", "default", "require", "include", "import",
    ])
});

static SECRET_FILE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(^|/)(\.env(\..+)?|id_rsa(\..+)?|id_ed25519(\..+)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials)$|\.(pem|key|p12|pfx|jks|keystore)$").unwrap()
});
static EXTRA_LOCKFILE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(^|/)(uv\.lock|bun\.lockb?|package\.resolved|flake\.lock|gemfile\.lock|composer\.lock|mix\.lock|podfile\.lock)$").unwrap()
});
static VENDOR_PATH_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)((^|/)(node_modules|vendor|third_party|dist|build|target|__pycache__|pods|deriveddata|minified)(/|$)|\.min\.(js|css|mjs)$|\.bundle\.js$|\.pb\.(go|cc|h|py|ts)$|_generated\.[a-z]+$|(^|/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|cargo\.lock|poetry\.lock|go\.sum)$)").unwrap()
});
static ALL_SENTINEL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)<｜|<\|[a-zA-Z0-9_]+\||</?think>|</?tool_call>|</?tool_response>|<(?:fim_prefix|fim_middle|fim_suffix|fim_pad|filename|reponame|file_sep|empty_output|user|assistant|system|thought|tool_call|tool_response)>").unwrap()
});
static CPP_HEADER_HINT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\b(namespace|template\s*<|class\s+[A-Za-z_]|std::|nullptr|constexpr|virtual\s+|public:|private:)\b").unwrap()
});
static SIG_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(import |from |export |def |async def |class |func |fn |pub |struct |enum |interface |type |const |let |#include|package )").unwrap()
});

pub fn slice_chars(text: &str, max_chars: usize) -> &str {
    match text.char_indices().nth(max_chars) {
        Some((idx, _)) => &text[..idx],
        None => text,
    }
}

pub fn canonicalize_rel_path(path: &str) -> String {
    let nfc: String = path.replace('\\', "/").nfc().collect();
    let mut s = nfc.trim();
    while let Some(rest) = s.strip_prefix("./") {
        s = rest;
    }
    s.trim_start_matches('/').to_string()
}

pub fn neutralize_retrieved_text(text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    let cleaned = text.replace('\0', "");
    ALL_SENTINEL_RE
        .replace_all(&cleaned, |c: &regex::Captures<'_>| format!("< {}", &c[0][1..]))
        .into_owned()
}

pub fn is_safe_repo_rel_path(rel_path: &str) -> (bool, &'static str) {
    let cpath = canonicalize_rel_path(rel_path);
    if cpath.is_empty() {
        return (false, "empty_path");
    }
    let parts: Vec<&str> = cpath.split('/').collect();
    if parts.iter().any(|&p| p == ".." || p == "." || p.is_empty()) {
        return (false, "path_traversal");
    }
    if parts[..parts.len().saturating_sub(1)]
        .iter()
        .any(|p| SKIP_DIRS.contains(p.to_lowercase().as_str()))
    {
        return (false, "skip_dir");
    }
    if SECRET_FILE_RE.is_match(&cpath) {
        return (false, "secret_file");
    }
    if VENDOR_PATH_RE.is_match(&cpath) || EXTRA_LOCKFILE_RE.is_match(&cpath) {
        return (false, "vendor_or_lockfile");
    }
    (true, "ok")
}

pub fn split_lines(text: &str, keepends: bool) -> Vec<&str> {
    let bytes = text.as_bytes();
    let (mut lines, mut start, mut i) = (Vec::new(), 0usize, 0usize);
    while i < bytes.len() {
        if bytes[i] == b'\n' || bytes[i] == b'\r' {
            let end_no_nl = i;
            i += if bytes[i] == b'\r' && i + 1 < bytes.len() && bytes[i + 1] == b'\n' { 2 } else { 1 };
            lines.push(&text[start..if keepends { i } else { end_no_nl }]);
            start = i;
        } else {
            i += 1;
        }
    }
    if start < bytes.len() {
        lines.push(&text[start..]);
    }
    lines
}

pub fn is_eligible_source_content(content: &str) -> (bool, &'static str) {
    if content.is_empty() {
        return (false, "empty_content");
    }
    if content.contains('\0') {
        return (false, "binary_nul");
    }
    if content.len() > MAX_FILE_BYTES {
        return (false, "exceeds_256kib");
    }
    if split_lines(content, false).iter().any(|l| l.chars().count() > MAX_LINE_CHARS) {
        return (false, "minified_long_line");
    }
    (true, "ok")
}

pub fn py_dirname(path: &str) -> &str {
    match path.rfind('/') {
        Some(0) => "/",
        Some(i) => path[..i].trim_end_matches('/'),
        None => "",
    }
}

pub fn py_basename(path: &str) -> &str {
    match path.rfind('/') {
        Some(i) => &path[i + 1..],
        None => path,
    }
}

pub fn py_splitext(path: &str) -> (&str, &str) {
    let sep = path.rfind('/').map(|i| i + 1).unwrap_or(0);
    let fname = &path[sep..];
    if let Some(dot) = fname.rfind('.')
        && fname[..dot].bytes().any(|b| b != b'.')
    {
        return (&path[..sep + dot], &path[sep + dot..]);
    }
    (path, "")
}

pub fn path_proximity(p1: &str, p2: &str) -> f64 {
    let d1: Vec<&str> = py_dirname(p1).split('/').collect();
    let d2: Vec<&str> = py_dirname(p2).split('/').collect();
    let common = d1.iter().zip(d2.iter()).take_while(|(a, b)| a == b).count();
    (common as f64) / (d1.len().max(d2.len()).max(1) as f64)
}

pub fn signature_truncate(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let (mut kept, mut cur) = (String::new(), 0usize);
    for (idx, ln) in split_lines(text, true).into_iter().enumerate() {
        if idx < 25 || SIG_RE.is_match(ln) {
            let n = ln.chars().count();
            if cur + n > max_chars {
                break;
            }
            kept.push_str(ln);
            cur += n;
        }
    }
    if cur < max_chars / 3 { slice_chars(text, max_chars).to_string() } else { kept }
}

pub fn detect_language_from_path(path: &str, content: &str) -> &'static str {
    let ext = py_splitext(path).1.to_lowercase();
    if ext == ".h" {
        return if CPP_HEADER_HINT_RE.is_match(slice_chars(content, 4096)) { "cpp" } else { "c" };
    }
    match ext.as_str() {
        ".py" | ".pyi" => "python",
        ".js" | ".mjs" | ".cjs" | ".jsx" => "javascript",
        ".ts" | ".mts" | ".cts" => "typescript",
        ".tsx" => "tsx",
        ".go" => "go",
        ".rs" => "rust",
        ".java" => "java",
        ".kt" | ".kts" => "kotlin",
        ".c" => "c",
        ".cc" | ".cpp" | ".cxx" | ".hpp" | ".hh" | ".hxx" => "cpp",
        ".cs" => "csharp",
        ".dart" => "dart",
        ".swift" => "swift",
        ".sh" | ".bash" | ".zsh" => "shell",
        ".sql" => "sql",
        ".md" => "markdown",
        ".json" => "json",
        ".yaml" | ".yml" => "yaml",
        ".toml" => "toml",
        ".html" | ".htm" => "html",
        _ => "unknown",
    }
}

pub fn resolve_ts_grammar(path: &str, language: &str, content: &str) -> Option<&'static str> {
    let ext = py_splitext(path).1.to_lowercase();
    match ext.as_str() {
        ".tsx" => return Some("tsx"),
        ".ts" => return Some("typescript"),
        ".sh" | ".bash" | ".zsh" => return Some("bash"),
        ".h" => {
            return Some(if CPP_HEADER_HINT_RE.is_match(slice_chars(content, 4096)) {
                "cpp"
            } else {
                "c"
            });
        }
        ".yaml" | ".yml" => return Some("yaml"),
        ".toml" => return Some("toml"),
        ".json" => return Some("json"),
        ".md" => return Some("markdown"),
        _ => {}
    }
    match language.to_lowercase().as_str() {
        "python" => Some("python"),
        "javascript" => Some("javascript"),
        "typescript" => Some("typescript"),
        "tsx" => Some("tsx"),
        "go" => Some("go"),
        "rust" => Some("rust"),
        "java" => Some("java"),
        "kotlin" => Some("kotlin"),
        "c" => Some("c"),
        "cpp" => Some("cpp"),
        "csharp" => Some("csharp"),
        "dart" => Some("dart"),
        "swift" => Some("swift"),
        "shell" => Some("bash"),
        "sql" => Some("sql"),
        "markdown" => Some("markdown"),
        "json" => Some("json"),
        "yaml" => Some("yaml"),
        "toml" => Some("toml"),
        "html" => Some("html"),
        _ => None,
    }
}

pub fn resolve_callgraph_grammar(path: &str, content: &str) -> (Option<&'static str>, &'static str) {
    let lang = detect_language_from_path(path, content);
    if lang == "unknown" {
        return (None, "unsupported_extension");
    }
    match resolve_ts_grammar(path, lang, content) {
        Some(g) if ALLOWED_CALLGRAPH_GRAMMARS.contains(&g) => (Some(g), "ok"),
        _ => (None, "unsupported_extension"),
    }
}

#[cfg(unix)]
fn read_non_symlink_bounded(path: &Path) -> Option<Vec<u8>> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let cpath = CString::new(path.as_os_str().as_bytes()).ok()?;
    let fd = unsafe { libc::open(cpath.as_ptr(), libc::O_RDONLY | libc::O_NOFOLLOW) };
    if fd < 0 {
        return None;
    }
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    let ok = unsafe { libc::fstat(fd, &mut st) } == 0
        && (st.st_mode & libc::S_IFMT) == libc::S_IFREG
        && st.st_size > 0
        && (st.st_size as usize) <= MAX_FILE_BYTES;
    if !ok {
        unsafe { libc::close(fd) };
        return None;
    }
    let (mut buf, mut total) = (vec![0u8; MAX_FILE_BYTES + 1], 0usize);
    while total < buf.len() {
        let n = unsafe {
            libc::read(fd, buf[total..].as_mut_ptr().cast::<libc::c_void>(), buf.len() - total)
        };
        if n <= 0 {
            break;
        }
        total += n as usize;
    }
    unsafe { libc::close(fd) };
    buf.truncate(total);
    if buf.len() > MAX_FILE_BYTES || buf.contains(&0) { None } else { Some(buf) }
}

#[cfg(not(unix))]
fn read_non_symlink_bounded(path: &Path) -> Option<Vec<u8>> {
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() == 0 || meta.len() as usize > MAX_FILE_BYTES {
        return None;
    }
    let raw = fs::read(path).ok()?;
    if raw.len() > MAX_FILE_BYTES || raw.contains(&0) { None } else { Some(raw) }
}

pub fn load_repo_files_safe(
    repo_root: &Path,
    exclude_target_path: Option<&str>,
    max_files: usize,
) -> BTreeMap<String, String> {
    let mut files = BTreeMap::new();
    let Ok(root_real) = fs::canonicalize(repo_root) else { return files };
    let excluded = exclude_target_path.map(canonicalize_rel_path).unwrap_or_default();
    let mut stack = vec![root_real.clone()];

    while let Some(dir) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        let (mut subdirs, mut fnames) = (Vec::new(), Vec::new());
        for entry in rd.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else { continue };
            if meta.file_type().is_symlink() {
                continue;
            }
            let name_str = entry.file_name().to_string_lossy().into_owned();
            if meta.is_dir() {
                if !SKIP_DIRS.contains(name_str.to_lowercase().as_str())
                    && let Ok(real_d) = fs::canonicalize(&path)
                    && (real_d == root_real || real_d.starts_with(&root_real))
                {
                    subdirs.push((name_str, path));
                }
            } else if meta.is_file() {
                fnames.push((name_str, path));
            }
        }
        subdirs.sort_by(|a, b| a.0.cmp(&b.0));
        fnames.sort_by(|a, b| a.0.cmp(&b.0));

        for (_, full) in fnames {
            if files.len() >= max_files {
                return files;
            }
            let Ok(rel_os) = full.strip_prefix(&root_real) else { continue };
            let rel = canonicalize_rel_path(&rel_os.to_string_lossy());
            if (!excluded.is_empty() && rel == excluded) || !is_safe_repo_rel_path(&rel).0 {
                continue;
            }
            let Ok(full_real) = fs::canonicalize(&full) else { continue };
            if !full_real.starts_with(&root_real) {
                continue;
            }
            let Some(raw) = read_non_symlink_bounded(&full) else { continue };
            let Ok(text) = String::from_utf8(raw) else { continue };
            if is_eligible_source_content(&text).0 {
                files.insert(rel, text);
            }
        }
        for (_, sub) in subdirs.into_iter().rev() {
            stack.push(sub);
        }
    }
    files
}
