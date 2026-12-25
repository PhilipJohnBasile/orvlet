// SPDX-License-Identifier: Apache-2.0
// Hybrid FTS5 BM25 + Tree-sitter symbol IDF + 1-hop call/import graph agent code localization.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::Instant;

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::index::open_index_db;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocateMode {
    #[default]
    HybridGraph,
    Bm25SymbolBaseline,
}

impl LocateMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::HybridGraph => "hybrid_graph",
            Self::Bm25SymbolBaseline => "bm25_symbol_baseline",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct LocateHit {
    pub path: String,
    pub score: f64,
    pub bm25_score: f64,
    pub symbol_score: f64,
    pub path_score: f64,
    pub graph_score: f64,
    pub matched_symbols: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct LocateResult {
    pub mode: String,
    pub query_terms: Vec<String>,
    pub hits: Vec<LocateHit>,
    pub elapsed_ms: f64,
}

const QUERY_STOPWORDS: &[&str] = &[
    "the", "and", "for", "that", "this", "with", "from", "into", "when", "where", "what", "which",
    "should", "would", "could", "have", "has", "had", "been", "being", "does", "done", "make",
    "file", "files", "code", "line", "lines", "bug", "fix", "issue", "error", "fail", "fails",
    "failed", "test", "tests", "function", "method", "class", "module", "return", "returns",
    "value", "values", "using", "used", "after", "before", "only", "also", "then", "than",
];

fn split_identifier_parts(ident: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut cur = String::new();
    let chars: Vec<char> = ident.chars().collect();
    for (i, &ch) in chars.iter().enumerate() {
        if ch == '_' {
            if !cur.is_empty() {
                parts.push(cur.to_lowercase());
                cur.clear();
            }
            continue;
        }
        let prev_lower = i > 0 && chars[i - 1].is_lowercase();
        let next_lower = i + 1 < chars.len() && chars[i + 1].is_lowercase();
        if ch.is_uppercase() && !cur.is_empty() && (prev_lower || next_lower) {
            parts.push(cur.to_lowercase());
            cur.clear();
        }
        cur.push(ch);
    }
    if !cur.is_empty() {
        parts.push(cur.to_lowercase());
    }
    parts
}

pub fn extract_query_terms(query: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut cur = String::new();
    let flush = |tok: &str, out: &mut Vec<String>, seen: &mut HashSet<String>| {
        let lower = tok.to_lowercase();
        if lower.len() >= 3 && !QUERY_STOPWORDS.contains(&lower.as_str()) && seen.insert(lower.clone()) {
            out.push(lower);
        }
        for sub in split_identifier_parts(tok) {
            if sub.len() >= 3 && !QUERY_STOPWORDS.contains(&sub.as_str()) && seen.insert(sub.clone()) {
                out.push(sub);
            }
        }
    };
    for ch in query.chars() {
        if ch.is_alphanumeric() || ch == '_' {
            cur.push(ch);
        } else if !cur.is_empty() {
            flush(&cur, &mut out, &mut seen);
            cur.clear();
        }
    }
    if !cur.is_empty() {
        flush(&cur, &mut out, &mut seen);
    }
    out.truncate(32);
    out
}

fn round6(v: f64) -> f64 {
    let r = (v * 1e6).round_ties_even() / 1e6;
    if r == 0.0 { 0.0 } else { r }
}

pub fn locate_with_conn(
    conn: &Connection,
    query: &str,
    limit: usize,
    mode: LocateMode,
) -> Result<LocateResult, String> {
    let t0 = Instant::now();
    let terms = extract_query_terms(query);
    if terms.is_empty() || limit == 0 {
        return Ok(LocateResult {
            mode: mode.as_str().to_string(),
            query_terms: terms,
            hits: Vec::new(),
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
        });
    }

    let n_files = conn
        .query_row("SELECT COUNT(*) FROM files", [], |r| r.get::<_, i64>(0))
        .unwrap_or(1)
        .max(1) as f64;

    let mut bm25_by_path: HashMap<String, f64> = HashMap::new();
    let fts_expr = terms
        .iter()
        .map(|t| format!("\"{}\"", t.replace('"', "")))
        .collect::<Vec<_>>()
        .join(" OR ");
    {
        let mut stmt = conn
            .prepare(
                "SELECT path, bm25(files_fts, 4.0, 3.0, 2.0, 1.0) AS rank
                 FROM files_fts
                 WHERE files_fts MATCH ?1
                 ORDER BY rank ASC
                 LIMIT 128",
            )
            .map_err(|e| format!("fts_prepare_failed: {e}"))?;
        let rows = stmt
            .query_map([&fts_expr], |r| Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?)))
            .map_err(|e| format!("fts_query_failed: {e}"))?;
        for (path, raw_rank) in rows.flatten() {
            // SQLite FTS5 bm25() returns negative scores where more negative = stronger match.
            let pos = (-raw_rank).max(0.0);
            bm25_by_path.insert(path, pos);
        }
    }

    // Exact & case-insensitive symbol-name IDF boost
    let mut sym_by_path: HashMap<String, f64> = HashMap::new();
    let mut matched_syms: HashMap<String, Vec<String>> = HashMap::new();
    let mut seen_sym_hit: HashSet<(String, String)> = HashSet::new();
    {
        let mut stmt = conn
            .prepare("SELECT path, short_name, qualified_name FROM symbols WHERE lower(short_name) = ?1")
            .map_err(|e| format!("sym_prepare_failed: {e}"))?;
        for term in &terms {
            let rows = stmt
                .query_map([term], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
                })
                .map_err(|e| format!("sym_query_failed: {e}"))?;
            let hits: Vec<(String, String, String)> = rows.flatten().collect();
            if hits.is_empty() {
                continue;
            }
            let df_files: HashSet<&str> = hits.iter().map(|(p, _, _)| p.as_str()).collect();
            let idf = ((n_files + 1.0) / (df_files.len() as f64 + 0.5)).ln() + 1.0;
            for (path, short, qual) in hits {
                if seen_sym_hit.insert((path.clone(), short.clone())) {
                    *sym_by_path.entry(path.clone()).or_default() += 2.2 * idf;
                    let list = matched_syms.entry(path).or_default();
                    if list.len() < 6 {
                        list.push(qual);
                    }
                }
            }
        }
    }

    // Path lexical token overlap across candidate files
    let mut candidates: HashSet<String> = HashSet::new();
    candidates.extend(bm25_by_path.keys().cloned());
    candidates.extend(sym_by_path.keys().cloned());

    let mut path_scores: HashMap<String, f64> = HashMap::new();
    for path in &candidates {
        let lower_path = path.to_lowercase();
        let hits = terms.iter().filter(|t| lower_path.contains(t.as_str())).count();
        if hits > 0 {
            path_scores.insert(path.clone(), 1.5 * (hits as f64));
        }
    }

    let mut base_scores: HashMap<String, f64> = HashMap::new();
    for path in &candidates {
        let s = bm25_by_path.get(path).copied().unwrap_or(0.0)
            + sym_by_path.get(path).copied().unwrap_or(0.0)
            + path_scores.get(path).copied().unwrap_or(0.0);
        base_scores.insert(path.clone(), s);
    }

    // 1-hop import + call graph propagation (HybridGraph mode only)
    let mut graph_scores: HashMap<String, f64> = HashMap::new();
    if mode == LocateMode::HybridGraph && !base_scores.is_empty() {
        let mut seeds: Vec<(&String, f64)> = base_scores.iter().map(|(p, &s)| (p, s)).collect();
        seeds.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.as_bytes().cmp(b.0.as_bytes())));
        seeds.truncate(12);

        let mut out_stmt = conn
            .prepare("SELECT dst_path, weight FROM edges WHERE src_path = ?1")
            .map_err(|e| format!("edge_out_prepare: {e}"))?;
        let mut in_stmt = conn
            .prepare("SELECT src_path, weight FROM edges WHERE dst_path = ?1")
            .map_err(|e| format!("edge_in_prepare: {e}"))?;

        for (seed_path, seed_score) in seeds {
            if seed_score <= 0.0 {
                continue;
            }
            let damped = seed_score.ln_1p();
            for (dst, w) in out_stmt
                .query_map([seed_path], |r| Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?)))
                .map_err(|e| format!("edge_out_query: {e}"))?
                .flatten()
            {
                *graph_scores.entry(dst).or_default() += damped * w * 1.45;
            }
            for (src, w) in in_stmt
                .query_map([seed_path], |r| Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?)))
                .map_err(|e| format!("edge_in_query: {e}"))?
                .flatten()
            {
                *graph_scores.entry(src).or_default() += damped * w * 0.65;
            }
        }
        candidates.extend(graph_scores.keys().cloned());
    }

    let mut ranked: Vec<LocateHit> = candidates
        .into_iter()
        .map(|path| {
            let bm25_score = bm25_by_path.get(&path).copied().unwrap_or(0.0);
            let symbol_score = sym_by_path.get(&path).copied().unwrap_or(0.0);
            let path_score = path_scores.get(&path).copied().unwrap_or(0.0);
            let graph_score = graph_scores.get(&path).copied().unwrap_or(0.0);
            let score = bm25_score + symbol_score + path_score + graph_score;
            LocateHit {
                matched_symbols: matched_syms.remove(&path).unwrap_or_default(),
                path,
                score: round6(score),
                bm25_score: round6(bm25_score),
                symbol_score: round6(symbol_score),
                path_score: round6(path_score),
                graph_score: round6(graph_score),
            }
        })
        .collect();

    ranked.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| a.path.as_bytes().cmp(b.path.as_bytes()))
    });
    ranked.truncate(limit);

    Ok(LocateResult {
        mode: mode.as_str().to_string(),
        query_terms: terms,
        hits: ranked,
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
    })
}

pub fn locate_in_index(
    db_path: &Path,
    query: &str,
    limit: usize,
    mode: LocateMode,
) -> Result<LocateResult, String> {
    let conn = open_index_db(db_path)?;
    locate_with_conn(&conn, query, limit, mode)
}
