// SPDX-License-Identifier: Apache-2.0
// Out-of-tree SQLite WAL + FTS5 + Tree-sitter symbol/import/call-graph incremental indexer.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::Instant;

use orvlet_fim_retriever::{
    FileAstFacts, MAX_AST_NODES_PER_FILE, canonicalize_rel_path, load_repo_files_safe,
    parse_file_ast_facts,
};
use rusqlite::{Connection, params};
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct IndexStats {
    pub files_total: usize,
    pub files_indexed: usize,
    pub files_unchanged: usize,
    pub files_deleted: usize,
    pub symbols_total: usize,
    pub edges_total: usize,
    pub elapsed_ms: f64,
    pub db_path: String,
}

fn resolve_path_for_containment(path: &Path) -> Result<PathBuf, String> {
    if let Ok(c) = fs::canonicalize(path) {
        return Ok(c);
    }
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| format!("cwd_error: {e}"))?
            .join(path)
    };
    let mut existing = abs.clone();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    while !existing.exists() {
        let Some(name) = existing.file_name() else { break };
        tail.push(name.to_os_string());
        if !existing.pop() {
            break;
        }
    }
    let mut base = fs::canonicalize(&existing).unwrap_or(existing);
    for part in tail.into_iter().rev() {
        match Component::Normal(&part) {
            Component::Normal(p) => base.push(p),
            _ => {}
        }
    }
    Ok(base)
}

/// Fail closed if `db_path` resides inside or equals `repo_root` (zero repo-local index poisoning).
pub fn assert_out_of_tree(repo_root: &Path, db_path: &Path) -> Result<(), String> {
    let root_real = fs::canonicalize(repo_root)
        .map_err(|e| format!("invalid_repo_root: {e}"))?;
    let db_real = resolve_path_for_containment(db_path)?;
    if db_real == root_real || db_real.starts_with(&root_real) {
        return Err(format!(
            "repo_local_index_poisoning_refused: db_path '{}' lies inside repo_root '{}'",
            db_real.display(),
            root_real.display()
        ));
    }
    Ok(())
}

fn content_digest_128(text: &str) -> String {
    let mut h1: u64 = 0xcbf2_9ce4_8422_2325;
    let mut h2: u64 = 0x8422_2325_cbf2_9ce4;
    for (i, &b) in text.as_bytes().iter().enumerate() {
        h1 ^= b as u64;
        h1 = h1.wrapping_mul(0x0000_0100_0000_01b3);
        h2 ^= (b as u64).wrapping_add((i as u64).wrapping_mul(31));
        h2 = h2.wrapping_mul(0x9e37_79b9_7f4a_7c15);
    }
    format!("{h1:016x}{h2:016x}")
}

pub fn open_index_db(db_path: &Path) -> Result<Connection, String> {
    if let Some(parent) = db_path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent).map_err(|e| format!("db_dir_create_failed: {e}"))?;
    }
    let conn = Connection::open(db_path).map_err(|e| format!("sqlite_open_failed: {e}"))?;
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA temp_store = MEMORY;
         PRAGMA foreign_keys = ON;
         CREATE TABLE IF NOT EXISTS files (
             path TEXT PRIMARY KEY,
             content_hash TEXT NOT NULL,
             grammar TEXT,
             symbol_count INTEGER NOT NULL
         );
         CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5(
             path,
             symbols,
             imports,
             body,
             tokenize = 'unicode61 tokenchars ''_'''
         );
         CREATE TABLE IF NOT EXISTS symbols (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             path TEXT NOT NULL,
             qualified_name TEXT NOT NULL,
             short_name TEXT NOT NULL,
             start_b INTEGER NOT NULL,
             sig_end_b INTEGER NOT NULL,
             end_b INTEGER NOT NULL,
             signature_text TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_symbols_short ON symbols(short_name);
         CREATE INDEX IF NOT EXISTS idx_symbols_path ON symbols(path);
         CREATE TABLE IF NOT EXISTS file_imports (
             path TEXT NOT NULL,
             token TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_file_imports_path ON file_imports(path);
         CREATE TABLE IF NOT EXISTS raw_calls (
             src_path TEXT NOT NULL,
             callee_text TEXT NOT NULL,
             receiver_text TEXT NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_file_imports_token ON file_imports(token);
         CREATE INDEX IF NOT EXISTS idx_raw_calls_callee ON raw_calls(callee_text);
         CREATE INDEX IF NOT EXISTS idx_raw_calls_src ON raw_calls(src_path);
         CREATE TABLE IF NOT EXISTS edges (
             src_path TEXT NOT NULL,
             dst_path TEXT NOT NULL,
             kind TEXT NOT NULL,
             symbol TEXT NOT NULL,
             weight REAL NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_edges_src ON edges(src_path);
         CREATE INDEX IF NOT EXISTS idx_edges_dst ON edges(dst_path);",
    )
    .map_err(|e| format!("sqlite_schema_failed: {e}"))?;
    Ok(conn)
}

fn refresh_affected_edges(tx: &rusqlite::Transaction<'_>) -> Result<usize, String> {
    tx.execute("DELETE FROM edges WHERE src_path IN (SELECT path FROM affected_sources)", [])
        .map_err(|e| format!("edges_clear_failed: {e}"))?;

    let mut path_stems: HashMap<String, Vec<String>> = HashMap::new();
    {
        let mut stmt = tx
            .prepare("SELECT path FROM files")
            .map_err(|e| format!("files_scan_failed: {e}"))?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| format!("files_query_failed: {e}"))?;
        for path in rows.flatten() {
            let noext = match path.rfind('.') {
                Some(i) if path[..i].rfind('/').map(|s| s < i).unwrap_or(true) => &path[..i],
                _ => path.as_str(),
            }
            .to_lowercase();
            let base = noext.rsplit('/').next().unwrap_or(&noext).to_string();
            path_stems.entry(noext).or_default().push(path.clone());
            if !base.is_empty() {
                path_stems.entry(base).or_default().push(path);
            }
        }
    }

    let mut defs_by_short: HashMap<String, Vec<(String, String)>> = HashMap::new();
    {
        let mut stmt = tx
            .prepare("SELECT short_name, path, qualified_name FROM symbols")
            .map_err(|e| format!("symbols_scan_failed: {e}"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| format!("symbols_query_failed: {e}"))?;
        for (short, path, qual) in rows.flatten() {
            defs_by_short.entry(short).or_default().push((path, qual));
        }
    }

    let mut edge_weights: HashMap<(String, String, &'static str, String), f64> = HashMap::new();
    {
        let mut stmt = tx
            .prepare("SELECT path, token FROM file_imports WHERE path IN (SELECT path FROM affected_sources)")
            .map_err(|e| format!("imports_scan_failed: {e}"))?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| format!("imports_query_failed: {e}"))?;
        for (src, tok) in rows.flatten() {
            if let Some(dsts) = path_stems.get(&tok) {
                for dst in dsts {
                    if dst != &src {
                        let e = edge_weights
                            .entry((src.clone(), dst.clone(), "import", tok.clone()))
                            .or_insert(0.0);
                        *e = (*e).max(1.2);
                    }
                }
            }
        }
    }

    {
        let mut stmt = tx
            .prepare("SELECT src_path, callee_text, receiver_text FROM raw_calls WHERE src_path IN (SELECT path FROM affected_sources)")
            .map_err(|e| format!("calls_scan_failed: {e}"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| format!("calls_query_failed: {e}"))?;
        for (src, callee, recv) in rows.flatten() {
            let Some(cands) = defs_by_short.get(&callee) else {
                continue;
            };
            // Skip overly generic symbols defined in >8 files to prevent noisy hub flooding
            if cands.len() > 8 {
                continue;
            }
            for (dst, qual) in cands {
                if dst == &src {
                    continue;
                }
                let mut w = 0.85;
                if !recv.is_empty() {
                    let rl = recv.to_lowercase();
                    let stem = dst
                        .rsplit('/')
                        .next()
                        .unwrap_or(dst)
                        .split('.')
                        .next()
                        .unwrap_or("")
                        .to_lowercase();
                    let q_match = qual
                        .split('.')
                        .take(qual.split('.').count().saturating_sub(1))
                        .any(|s| s.to_lowercase() == rl);
                    if rl == stem || q_match {
                        w = 1.5;
                    }
                }
                let e = edge_weights
                    .entry((src.clone(), dst.clone(), "call", callee.clone()))
                    .or_insert(0.0);
                *e = (*e).max(w);
            }
        }
    }

    let mut ins = tx
        .prepare("INSERT INTO edges(src_path, dst_path, kind, symbol, weight) VALUES (?1, ?2, ?3, ?4, ?5)")
        .map_err(|e| format!("edges_prepare_failed: {e}"))?;
    for ((src, dst, kind, sym), w) in edge_weights {
        ins.execute(params![src, dst, kind, sym, w])
            .map_err(|e| format!("edges_insert_failed: {e}"))?;
    }
    tx.query_row("SELECT COUNT(*) FROM edges", [], |row| row.get::<_, i64>(0))
        .map(|n| n as usize).map_err(|e| format!("edges_count_failed: {e}"))
}

pub fn index_repo_files(
    repo_files: &BTreeMap<String, String>,
    db_path: &Path,
) -> Result<IndexStats, String> {
    let t0 = Instant::now();
    let mut conn = open_index_db(db_path)?;

    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| format!("tx_start_failed: {e}"))?;
    let mut existing_hashes: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = tx
            .prepare("SELECT path, content_hash FROM files")
            .map_err(|e| format!("existing_hash_prepare: {e}"))?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| format!("existing_hash_query: {e}"))?;
        for (p, h) in rows.flatten() {
            existing_hashes.insert(p, h);
        }
    }

    let mut normalized: BTreeMap<String, &str> = BTreeMap::new();
    for (raw_p, content) in repo_files {
        let cp = canonicalize_rel_path(raw_p);
        if !cp.is_empty() {
            normalized.insert(cp, content.as_str());
        }
    }

    let mut to_parse: Vec<(String, String, FileAstFacts)> = Vec::new();
    let mut files_unchanged = 0usize;
    let mut seen_current: HashSet<String> = HashSet::new();
    for (cpath, content) in &normalized {
        let digest = content_digest_128(content);
        if existing_hashes.get(cpath).is_some_and(|h| h == &digest) {
            seen_current.insert(cpath.clone());
            files_unchanged += 1;
            continue;
        }
        if let Some(facts) = parse_file_ast_facts(cpath, content, MAX_AST_NODES_PER_FILE, None)
            && !facts.status.starts_with("skipped:")
        {
            seen_current.insert(cpath.clone());
            to_parse.push((cpath.clone(), digest, facts));
        }
    }

    let deleted_paths: Vec<String> = existing_hashes
        .keys()
        .filter(|p| !seen_current.contains(*p))
        .cloned()
        .collect();

    tx.execute_batch("CREATE TEMP TABLE affected_sources(path TEXT PRIMARY KEY);
                      CREATE TEMP TABLE changed_symbols(name TEXT PRIMARY KEY);")
        .map_err(|e| e.to_string())?;
    for path in deleted_paths.iter().chain(to_parse.iter().map(|entry| &entry.0)) {
        tx.execute("INSERT OR IGNORE INTO affected_sources VALUES (?1)", [path]).map_err(|e| e.to_string())?;
        let stem = Path::new(path).with_extension("").to_string_lossy().to_lowercase();
        tx.execute("INSERT OR IGNORE INTO affected_sources SELECT path FROM file_imports WHERE token IN (?1, ?2)",
            params![stem, stem.rsplit('/').next().unwrap_or(&stem)]).map_err(|e| e.to_string())?;
        tx.execute("INSERT OR IGNORE INTO changed_symbols SELECT short_name FROM symbols WHERE path = ?1",
            [path]).map_err(|e| e.to_string())?;
    }
    for del in &deleted_paths {
        tx.execute("DELETE FROM files WHERE path = ?1", params![del])
            .map_err(|e| format!("delete_file_failed: {e}"))?;
        tx.execute("DELETE FROM files_fts WHERE path = ?1", params![del])
            .map_err(|e| format!("delete_fts_failed: {e}"))?;
        tx.execute("DELETE FROM symbols WHERE path = ?1", params![del])
            .map_err(|e| format!("delete_sym_failed: {e}"))?;
        tx.execute("DELETE FROM file_imports WHERE path = ?1", params![del])
            .map_err(|e| format!("delete_imp_failed: {e}"))?;
        tx.execute("DELETE FROM raw_calls WHERE src_path = ?1", params![del])
            .map_err(|e| format!("delete_call_failed: {e}"))?;
    }

    let files_indexed = to_parse.len();
    for (cpath, digest, facts) in &to_parse {
        tx.execute("DELETE FROM files_fts WHERE path = ?1", params![cpath])
            .map_err(|e| format!("upsert_fts_del: {e}"))?;
        tx.execute("DELETE FROM symbols WHERE path = ?1", params![cpath])
            .map_err(|e| format!("upsert_sym_del: {e}"))?;
        tx.execute("DELETE FROM file_imports WHERE path = ?1", params![cpath])
            .map_err(|e| format!("upsert_imp_del: {e}"))?;
        tx.execute("DELETE FROM raw_calls WHERE src_path = ?1", params![cpath])
            .map_err(|e| format!("upsert_call_del: {e}"))?;

        tx.execute(
            "INSERT OR REPLACE INTO files(path, content_hash, grammar, symbol_count) VALUES (?1, ?2, ?3, ?4)",
            params![cpath, digest, facts.grammar, facts.defs.len() as i64],
        )
        .map_err(|e| format!("insert_file_failed: {e}"))?;

        let sym_blob = facts
            .defs
            .iter()
            .map(|d| format!("{} {}", d.short_name, d.qualified_name))
            .collect::<Vec<_>>()
            .join(" ");
        let imp_blob = facts.imports.iter().cloned().collect::<Vec<_>>().join(" ");
        tx.execute(
            "INSERT INTO files_fts(path, symbols, imports, body) VALUES (?1, ?2, ?3, ?4)",
            params![cpath, sym_blob, imp_blob, facts.raw_text],
        )
        .map_err(|e| format!("insert_fts_failed: {e}"))?;

        for d in &facts.defs {
            tx.execute("INSERT OR IGNORE INTO changed_symbols VALUES (?1)", [&d.short_name]).map_err(|e| e.to_string())?;
            tx.execute(
                "INSERT INTO symbols(path, qualified_name, short_name, start_b, sig_end_b, end_b, signature_text) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![cpath, d.qualified_name, d.short_name, d.start_b as i64, d.sig_end_b as i64, d.end_b as i64, d.signature_text],
            )
            .map_err(|e| format!("insert_sym_failed: {e}"))?;
        }
        for imp in &facts.imports {
            tx.execute(
                "INSERT INTO file_imports(path, token) VALUES (?1, ?2)",
                params![cpath, imp],
            )
            .map_err(|e| format!("insert_imp_failed: {e}"))?;
        }
        for cs in &facts.calls {
            tx.execute(
                "INSERT INTO raw_calls(src_path, callee_text, receiver_text) VALUES (?1, ?2, ?3)",
                params![cpath, cs.callee_text, cs.receiver_text],
            )
            .map_err(|e| format!("insert_call_failed: {e}"))?;
        }
    }

    let edges_total = if files_indexed > 0 || !deleted_paths.is_empty() {
        tx.execute("INSERT OR IGNORE INTO affected_sources SELECT src_path FROM raw_calls WHERE callee_text IN (SELECT name FROM changed_symbols)", []).map_err(|e| e.to_string())?;
        refresh_affected_edges(&tx)?
    } else {
        tx.query_row("SELECT COUNT(*) FROM edges", [], |r| r.get::<_, i64>(0))
            .unwrap_or(0) as usize
    };
    let files_total = tx
        .query_row("SELECT COUNT(*) FROM files", [], |r| r.get::<_, i64>(0))
        .unwrap_or(0) as usize;
    let symbols_total = tx
        .query_row("SELECT COUNT(*) FROM symbols", [], |r| r.get::<_, i64>(0))
        .unwrap_or(0) as usize;

    tx.commit().map_err(|e| format!("tx_commit_failed: {e}"))?;

    Ok(IndexStats {
        files_total,
        files_indexed,
        files_unchanged,
        files_deleted: deleted_paths.len(),
        symbols_total,
        edges_total,
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
        db_path: db_path.display().to_string(),
    })
}

pub fn index_repository(
    repo_root: &Path,
    db_path: &Path,
    max_files: usize,
) -> Result<IndexStats, String> {
    assert_out_of_tree(repo_root, db_path)?;
    let files = load_repo_files_safe(repo_root, None, max_files.saturating_add(1));
    if files.len() > max_files { return Err(format!("repository_file_limit_exceeded: cap {max_files}")); }
    index_repo_files(&files, db_path)
}
