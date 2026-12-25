// SPDX-License-Identifier: Apache-2.0
// Deterministic ranking, Anchor-0 invariance, token-budget enforcement, and packed Qwen repo-FIM assembly.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::ast::{
    CallSite, FileAstFacts, RepoCallGraphIndex, SymbolDef, build_repo_callgraph_index,
    extract_imports_from_text, parse_file_ast_facts,
};
use crate::security::{
    FimTokenizerDialect, GENERIC_METHOD_STOPLIST, MAX_AST_NODES_PER_FILE, canonicalize_rel_path,
    detect_language_from_path, neutralize_retrieved_text, path_proximity, py_basename, py_splitext,
    signature_truncate, split_lines,
};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RenderMode {
    #[default]
    SignatureTruncate,
    AstCalleeExcerpts,
}

impl RenderMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SignatureTruncate => "signature_truncate",
            Self::AstCalleeExcerpts => "ast_callee_excerpts",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct RetrieveOptions {
    pub anchor_stable: bool,
    pub render_mode: RenderMode,
    pub max_siblings: usize,
    pub max_sibling_tokens: usize,
    pub max_prompt_tokens: usize,
    pub deadline_ms: f64,
    pub repo_name: String,
    pub use_deterministic_tokenizer: bool,
    pub tokenizer_dialect: FimTokenizerDialect,
}

impl Default for RetrieveOptions {
    fn default() -> Self {
        Self {
            anchor_stable: true,
            render_mode: RenderMode::SignatureTruncate,
            max_siblings: 3,
            max_sibling_tokens: 384,
            max_prompt_tokens: 1792,
            deadline_ms: 500.0,
            repo_name: String::new(),
            use_deterministic_tokenizer: false,
            tokenizer_dialect: FimTokenizerDialect::Qwen3Wisp20,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RetrievalResult {
    pub status: String,
    pub siblings: Vec<(String, String)>,
    pub ranked_paths_all: Vec<String>,
    pub scores_by_path: BTreeMap<String, f64>,
    pub cold_build_ms: f64,
    pub lookup_ms: f64,
    pub anchor_stable: bool,
    pub render_mode: String,
    pub tokenizer_dialect: String,
    pub fallback_files: Vec<String>,
    pub skipped_files: BTreeMap<String, String>,
    pub reason: String,
    pub packed_repo_context: String,
    pub header_token_ids: Option<Vec<u32>>,
}

pub trait FimTokenizer {
    fn encode(&self, text: &str) -> Vec<u32>;
    fn decode(&self, ids: &[u32]) -> String;
}

#[derive(Debug, Default, Clone, Copy)]
pub struct DeterministicTestTokenizer {
    pub dialect: FimTokenizerDialect,
}

impl DeterministicTestTokenizer {
    pub const fn with_dialect(dialect: FimTokenizerDialect) -> Self {
        Self { dialect }
    }
}

const QWEN3_SPECIALS: &[(&str, u32)] = &[
    ("<|endoftext|>", 248_044), ("<|im_start|>", 248_045), ("<|im_end|>", 248_046),
    ("<|fim_prefix|>", 248_060), ("<|fim_middle|>", 248_061), ("<|fim_suffix|>", 248_062),
    ("<|fim_pad|>", 248_063), ("<|repo_name|>", 248_064), ("<|file_sep|>", 248_065),
    ("<think>", 248_068), ("</think>", 248_069),
];

const QWEN25_SPECIALS: &[(&str, u32)] = &[
    ("<|endoftext|>", 151_643), ("<|im_start|>", 151_644), ("<|im_end|>", 151_645),
    ("<|fim_prefix|>", 151_659), ("<|fim_middle|>", 151_660), ("<|fim_suffix|>", 151_661),
    ("<|fim_pad|>", 151_662), ("<|repo_name|>", 151_663), ("<|file_sep|>", 151_664),
    ("<think>", 151_667), ("</think>", 151_668),
];

impl FimTokenizer for DeterministicTestTokenizer {
    fn encode(&self, text: &str) -> Vec<u32> {
        let specials = match self.dialect {
            FimTokenizerDialect::Qwen3Wisp20 => QWEN3_SPECIALS,
            FimTokenizerDialect::Qwen25Coder => QWEN25_SPECIALS,
        };
        let chars: Vec<char> = text.chars().collect();
        let (mut out, mut i, n) = (Vec::new(), 0usize, chars.len());
        while i < n {
            let rem: String = chars[i..].iter().collect();
            if let Some(&(tok, tid)) = specials.iter().find(|&&(t, _)| rem.starts_with(t)) {
                out.push(tid);
                i += tok.chars().count();
            } else {
                let chunk: String = chars[i..(i + 4).min(n)].iter().collect();
                let sum: usize = chunk.as_bytes().iter().map(|&b| b as usize).sum();
                out.push(100 + (sum % 50_000) as u32);
                i += 4;
            }
        }
        out
    }

    fn decode(&self, ids: &[u32]) -> String {
        "x".repeat(ids.len() * 4)
    }
}

fn round_even(val: f64, digits: i32) -> f64 {
    let scale = 10f64.powi(digits);
    let r = (val * scale).round_ties_even() / scale;
    if r == 0.0 { 0.0 } else { r }
}

fn extract_visible_calls_and_imports(
    target_path: &str,
    prefix: &str,
    suffix: &str,
    deadline: Option<Instant>,
) -> Option<(Vec<CallSite>, BTreeSet<String>)> {
    let mut combined_imports = extract_imports_from_text(prefix);
    combined_imports.extend(extract_imports_from_text(suffix));
    let mut all_calls = Vec::new();
    for seg in [prefix, suffix] {
        if seg.trim().is_empty() {
            continue;
        }
        if deadline.is_some_and(|dl| Instant::now() > dl) {
            return None;
        }
        all_calls.extend(parse_file_ast_facts(target_path, seg, MAX_AST_NODES_PER_FILE, deadline)?.calls);
    }
    Some((all_calls, combined_imports))
}

fn append_sorted_defs(
    defs: &[SymbolDef],
    seen: &mut HashSet<(usize, usize)>,
    out: &mut String,
    cur: &mut usize,
    max_chars: usize,
) {
    let mut sorted: Vec<&SymbolDef> = defs.iter().collect();
    sorted.sort_by(|a, b| {
        (a.start_b, a.end_b, a.qualified_name.as_str()).cmp(&(b.start_b, b.end_b, b.qualified_name.as_str()))
    });
    for d in sorted {
        if !seen.insert((d.start_b, d.end_b)) {
            continue;
        }
        let block = format!("{}\n", neutralize_retrieved_text(&d.signature_text));
        let b_len = block.chars().count();
        if *cur + b_len > max_chars {
            break;
        }
        out.push_str(&block);
        *cur += b_len;
    }
}

fn render_ast_callee_excerpt(facts: &FileAstFacts, matched_defs: &[SymbolDef], max_chars: usize) -> String {
    if matched_defs.is_empty() {
        return neutralize_retrieved_text(&signature_truncate(&facts.raw_text, max_chars));
    }
    let (mut parts, mut cur) = (String::new(), 0usize);
    for ln in split_lines(&facts.raw_text, false).into_iter().take(15) {
        let st = ln.trim();
        if ["import ", "from ", "use ", "#include", "package ", "export "]
            .iter()
            .any(|p| st.starts_with(p))
        {
            let clean_ln = format!("{}\n", neutralize_retrieved_text(ln));
            let c_len = clean_ln.chars().count();
            if cur + c_len <= max_chars / 3 {
                parts.push_str(&clean_ln);
                cur += c_len;
            }
        }
    }
    let mut seen = HashSet::new();
    append_sorted_defs(matched_defs, &mut seen, &mut parts, &mut cur, max_chars);
    if cur < max_chars / 4 {
        append_sorted_defs(&facts.defs, &mut seen, &mut parts, &mut cur, max_chars);
    }
    if parts.trim().is_empty() {
        neutralize_retrieved_text(&signature_truncate(&facts.raw_text, max_chars))
    } else {
        parts
    }
}

pub fn pack_qwen_repo_context_bytes(
    repo_name: &str,
    target_path: &str,
    siblings: &[(String, String)],
) -> String {
    let mut out = String::new();
    let clean_repo = neutralize_retrieved_text(repo_name);
    if !clean_repo.is_empty() {
        out.push_str(&format!("<|repo_name|>{clean_repo}\n"));
    }
    for (sp, sc) in siblings {
        let (csp, csc) = (neutralize_retrieved_text(sp), neutralize_retrieved_text(sc));
        out.push_str(&format!("<|file_sep|>{csp}\n{csc}"));
        if !csc.ends_with('\n') {
            out.push('\n');
        }
    }
    let clean_target = neutralize_retrieved_text(target_path);
    if !clean_target.is_empty() {
        out.push_str(&format!("<|file_sep|>{clean_target}\n"));
    }
    out
}

pub fn build_header_token_ids(
    tokenizer: &dyn FimTokenizer,
    repo_name: &str,
    target_path: &str,
    siblings: &[(String, String)],
    max_sibling_tokens: usize,
) -> Result<Vec<u32>, String> {
    build_header_token_ids_for_dialect(
        tokenizer, repo_name, target_path, siblings, max_sibling_tokens, FimTokenizerDialect::Qwen3Wisp20,
    )
}

pub fn build_header_token_ids_for_dialect(
    tokenizer: &dyn FimTokenizer,
    repo_name: &str,
    target_path: &str,
    siblings: &[(String, String)],
    max_sibling_tokens: usize,
    dialect: FimTokenizerDialect,
) -> Result<Vec<u32>, String> {
    let first_special = dialect.first_special_id();
    let vocab_size = dialect.vocab_size();
    let encode_clean = |s: &str| -> Result<Vec<u32>, String> {
        let ids = tokenizer.encode(&neutralize_retrieved_text(s));
        if ids.iter().any(|&tid| tid >= first_special) {
            return Err(format!(
                "Sentinel forgery detected in post-assembly retrieved context (tid >= {first_special} for {})",
                dialect.as_str()
            ));
        }
        Ok(ids)
    };
    let mut ids = Vec::new();
    if !repo_name.is_empty() {
        ids.push(dialect.tok_repo_name());
        ids.extend(encode_clean(&format!("{repo_name}\n"))?);
    }
    for (sp, sc) in siblings {
        ids.push(dialect.tok_file_sep());
        ids.extend(encode_clean(&format!("{sp}\n"))?);
        let body = if sc.ends_with('\n') { sc.clone() } else { format!("{sc}\n") };
        let mut c_ids = encode_clean(&body)?;
        c_ids.truncate(max_sibling_tokens);
        ids.extend(c_ids);
    }
    if !target_path.is_empty() {
        ids.push(dialect.tok_file_sep());
        ids.extend(encode_clean(&format!("{target_path}\n"))?);
    }
    if ids.iter().any(|&tid| tid >= vocab_size) {
        return Err(format!("Out-of-bounds token ID >= {vocab_size} for {}", dialect.as_str()));
    }
    Ok(ids)
}

fn enforce_token_budget_and_safety(
    tokenizer: Option<&dyn FimTokenizer>,
    siblings: Vec<(String, String)>,
    repo_name: &str,
    target_path: &str,
    max_sibling_tokens: usize,
    max_prompt_tokens: usize,
    dialect: FimTokenizerDialect,
) -> Result<Vec<(String, String)>, String> {
    let first_special = dialect.first_special_id();
    let mut cleaned = Vec::with_capacity(siblings.len());
    for (sp, sc) in siblings {
        let (csp, mut csc) = (neutralize_retrieved_text(&sp), neutralize_retrieved_text(&sc));
        if let Some(tok) = tokenizer {
            let mut ids = tok.encode(&csc);
            if ids.len() > max_sibling_tokens {
                ids.truncate(max_sibling_tokens);
                csc = neutralize_retrieved_text(&tok.decode(&ids));
            }
        }
        cleaned.push((csp, csc));
    }
    let Some(tok) = tokenizer else { return Ok(cleaned) };
    let mut assembled = String::new();
    for (sp, sc) in &cleaned {
        assembled.push_str(&format!("{sp}\n{sc}{}", if sc.ends_with('\n') { "" } else { "\n" }));
    }
    assembled.push_str(&format!("{}\n", neutralize_retrieved_text(target_path)));
    let hdr_ids = tok.encode(&assembled);
    if hdr_ids.iter().any(|&tid| tid >= first_special) {
        return Err(format!(
            "Sentinel forgery detected in post-assembly retrieved context (tid >= {first_special} for {})",
            dialect.as_str()
        ));
    }
    // Keep the highest-ranked tail. Count the same structural IDs emitted on the wire.
    let header_limit = max_prompt_tokens.saturating_sub(68);
    let mut used = build_header_token_ids_for_dialect(
        tok, repo_name, target_path, &[], max_sibling_tokens, dialect,
    )?.len();
    let mut keep_from = cleaned.len();
    for (index, sibling) in cleaned.iter().enumerate().rev() {
        let cost = build_header_token_ids_for_dialect(
            tok, "", "", std::slice::from_ref(sibling), max_sibling_tokens, dialect,
        )?.len();
        used = used.saturating_add(cost);
        if used > header_limit { break; }
        keep_from = index;
    }
    cleaned.drain(..keep_from);
    Ok(cleaned)
}

fn empty_status_result(
    status: &str,
    reason: &str,
    cold_build_ms: f64,
    lookup_ms: f64,
    opts: &RetrieveOptions,
    fallback_files: Vec<String>,
    skipped_files: BTreeMap<String, String>,
    packed_repo_context: String,
    header_token_ids: Option<Vec<u32>>,
) -> RetrievalResult {
    RetrievalResult {
        status: status.to_string(),
        siblings: Vec::new(),
        ranked_paths_all: Vec::new(),
        scores_by_path: BTreeMap::new(),
        cold_build_ms,
        lookup_ms,
        anchor_stable: opts.anchor_stable,
        render_mode: opts.render_mode.as_str().to_string(),
        tokenizer_dialect: opts.tokenizer_dialect.as_str().to_string(),
        fallback_files,
        skipped_files,
        reason: reason.to_string(),
        packed_repo_context,
        header_token_ids,
    }
}

pub fn retrieve_callgraph_siblings(
    repo_files: &BTreeMap<String, String>,
    target_path: &str,
    prefix: &str,
    suffix: &str,
    opts: &RetrieveOptions,
    tokenizer: Option<&dyn FimTokenizer>,
    prebuilt_index: Option<&RepoCallGraphIndex>,
) -> Result<RetrievalResult, String> {
    let t_start = Instant::now();
    let budget = Duration::try_from_secs_f64(opts.deadline_ms.max(0.0) / 1000.0)
        .map_err(|_| "Invalid retrieval deadline")?;
    let deadline = t_start.checked_add(budget).ok_or("Invalid retrieval deadline")?;
    let target_canon = canonicalize_rel_path(target_path);

    let owned_index: Option<RepoCallGraphIndex>;
    let cold_build_ms: f64;
    let index: &RepoCallGraphIndex = match prebuilt_index {
        Some(idx) if idx.excluded_target_path == target_canon => {
            cold_build_ms = 0.0;
            idx
        }
        _ => {
            let Some(built) = build_repo_callgraph_index(repo_files, &target_canon, Some(deadline)) else {
                return Ok(empty_status_result(
                    "budget_exceeded", "deadline_expired_during_index_build",
                    t_start.elapsed().as_secs_f64() * 1000.0, 0.0, opts, Vec::new(), BTreeMap::new(), String::new(), None,
                ));
            };
            cold_build_ms = built.build_ms;
            owned_index = Some(built);
            owned_index.as_ref().unwrap()
        }
    };

    let t_lookup = Instant::now();
    if index.files.is_empty() {
        let packed = pack_qwen_repo_context_bytes(&opts.repo_name, &target_canon, &[]);
        let hdr = tokenizer
            .map(|t| {
                build_header_token_ids_for_dialect(
                    t, &opts.repo_name, &target_canon, &[], opts.max_sibling_tokens, opts.tokenizer_dialect,
                )
            })
            .transpose()?;
        return Ok(empty_status_result(
            "empty_pool", "no_eligible_siblings", cold_build_ms,
            t_lookup.elapsed().as_secs_f64() * 1000.0, opts, Vec::new(), index.skipped_files.clone(), packed, hdr,
        ));
    }

    let target_stem = py_splitext(py_basename(&target_canon)).0.to_lowercase();
    let target_noext = py_splitext(&target_canon).0.to_lowercase();
    let target_lang = detect_language_from_path(&target_canon, "");

    let (visible_calls, visible_imports) = if opts.anchor_stable {
        (Vec::new(), BTreeSet::new())
    } else {
        let Some(vis) = extract_visible_calls_and_imports(&target_canon, prefix, suffix, Some(deadline)) else {
            return Ok(empty_status_result(
                "budget_exceeded", "deadline_expired_during_visible_parse", cold_build_ms,
                t_lookup.elapsed().as_secs_f64() * 1000.0, opts, Vec::new(), index.skipped_files.clone(), String::new(), None,
            ));
        };
        vis
    };

    let fallback_files: Vec<String> = index.files.iter().filter(|(_, f)| f.status == "regex_fallback").map(|(p, _)| p.clone()).collect();
    let mut scored_rows: Vec<(f64, String, usize, usize, String, Vec<SymbolDef>)> = Vec::with_capacity(index.files.len());

    for (spath, facts) in &index.files {
        if Instant::now() > deadline {
            return Ok(empty_status_result(
                "budget_exceeded", "deadline_expired_during_scoring", cold_build_ms,
                t_lookup.elapsed().as_secs_f64() * 1000.0, opts, fallback_files, index.skipped_files.clone(), String::new(), None,
            ));
        }
        let s_stem = py_splitext(py_basename(spath)).0.to_lowercase();
        let s_noext = py_splitext(spath).0.to_lowercase();
        let pprox = path_proximity(&target_canon, spath);
        let same_lang = if target_lang != "unknown" && detect_language_from_path(spath, &facts.raw_text) == target_lang { 1.0 } else { 0.0 };
        let inbound_imp = if !target_stem.is_empty() && (facts.imports.contains(&target_stem) || facts.imports.contains(&target_noext)) { 1.0 } else { 0.0 };
        let hub_score = index.in_degree_by_path.get(spath).copied().unwrap_or(0.0).ln_1p();

        let mut matched_defs: Vec<SymbolDef> = Vec::new();
        let score = if opts.anchor_stable {
            let imported = index.anchor_imports.contains(&s_stem) || index.anchor_imports.contains(&s_noext);
            5.0 * f64::from(imported) + 3.0 * pprox + 2.5 * inbound_imp + 0.9 * hub_score + 0.5 * same_lang + 0.1 * (facts.defs.len() as f64).ln_1p()
        } else {
            let imp_hit = if visible_imports.contains(&s_stem) || visible_imports.contains(&s_noext) { 1.0 } else { 0.0 };
            let mut def_by_short: HashMap<&str, Vec<&SymbolDef>> = HashMap::new();
            for d in &facts.defs {
                def_by_short.entry(d.short_name.as_str()).or_default().push(d);
            }
            let (mut call_score, mut seen_syms) = (0.0, HashSet::new());
            for cs in &visible_calls {
                let cname = cs.callee_text.as_str();
                if cname.chars().count() < 4 || GENERIC_METHOD_STOPLIST.contains(cname.to_lowercase().as_str()) {
                    continue;
                }
                let Some(cdefs) = def_by_short.get(cname) else { continue };
                let idf = index.symbol_idf.get(cname).copied().unwrap_or(1.0);
                let recv_match = !cs.receiver_text.is_empty() && {
                    let rl = cs.receiver_text.to_lowercase();
                    rl == s_stem || cdefs.iter().any(|d| {
                        let p: Vec<&str> = d.qualified_name.split('.').collect();
                        p.len() > 1 && p[..p.len() - 1].iter().any(|seg| seg.to_lowercase() == rl)
                    })
                };
                if seen_syms.insert(cname) {
                    call_score += if recv_match { 3.5 } else { 1.8 } * idf;
                    matched_defs.extend(cdefs.iter().map(|d| (*d).clone()));
                }
            }
            4.5 * imp_hit + call_score + 2.0 * pprox + 1.0 * inbound_imp + 0.4 * hub_score + 0.3 * same_lang
        };

        let (tie_sb, tie_eb, tie_qn) = facts
            .defs
            .first()
            .map(|d| (d.start_b, d.end_b, d.qualified_name.clone()))
            .unwrap_or((0, 0, String::new()));
        scored_rows.push((-round_even(score, 8), spath.clone(), tie_sb, tie_eb, tie_qn, matched_defs));
    }

    scored_rows.sort_by(|a, b| {
        a.0.total_cmp(&b.0)
            .then_with(|| a.1.as_bytes().cmp(b.1.as_bytes()))
            .then_with(|| (a.2, a.3, a.4.as_str()).cmp(&(b.2, b.3, b.4.as_str())))
    });

    let ranked_paths_all: Vec<String> = scored_rows.iter().map(|r| r.1.clone()).collect();
    let scores_by_path: BTreeMap<String, f64> = scored_rows.iter().map(|r| (r.1.clone(), round_even(-r.0, 6))).collect();

    let take_n = opts.max_siblings.min(scored_rows.len());
    let mut rendered_pairs = Vec::with_capacity(take_n);
    for (_, spath, _, _, _, mdefs) in scored_rows[..take_n].iter().rev() {
        let facts = &index.files[spath];
        let body = match opts.render_mode {
            RenderMode::AstCalleeExcerpts => render_ast_callee_excerpt(facts, mdefs, 1400),
            RenderMode::SignatureTruncate => neutralize_retrieved_text(&signature_truncate(&facts.raw_text, 1400)),
        };
        rendered_pairs.push((spath.clone(), body));
    }

    let final_sibs = enforce_token_budget_and_safety(
        tokenizer, rendered_pairs, &opts.repo_name, &target_canon, opts.max_sibling_tokens, opts.max_prompt_tokens, opts.tokenizer_dialect,
    )?;
    let packed_repo_context = pack_qwen_repo_context_bytes(&opts.repo_name, &target_canon, &final_sibs);
    let header_token_ids = tokenizer
        .map(|t| {
            build_header_token_ids_for_dialect(
                t, &opts.repo_name, &target_canon, &final_sibs, opts.max_sibling_tokens, opts.tokenizer_dialect,
            )
        })
        .transpose()?;

    Ok(RetrievalResult {
        status: "ok".to_string(),
        siblings: final_sibs,
        ranked_paths_all,
        scores_by_path,
        cold_build_ms,
        lookup_ms: t_lookup.elapsed().as_secs_f64() * 1000.0,
        anchor_stable: opts.anchor_stable,
        render_mode: opts.render_mode.as_str().to_string(),
        tokenizer_dialect: opts.tokenizer_dialect.as_str().to_string(),
        fallback_files,
        skipped_files: index.skipped_files.clone(),
        reason: "ok".to_string(),
        packed_repo_context,
        header_token_ids,
    })
}

#[derive(Debug, Clone, Deserialize)]
pub struct EvalCase {
    pub repo_files: BTreeMap<String, String>,
    pub target_path: String,
    pub prefix: String,
    pub suffix: String,
    #[serde(default)]
    pub gold_cochanged_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct EvalSummary {
    pub n_cases_total: usize,
    pub n_labeled_reachable: usize,
    pub label_coverage: f64,
    pub n_unreachable_added_only: usize,
    pub n_budget_exceeded: usize,
    pub fcf_at_1: f64,
    pub fcf_at_3: f64,
    pub fcf_at_5_diagnostic: f64,
    pub cold_build_p50_ms: f64,
    pub cold_build_p95_ms: f64,
    pub warm_lookup_p50_ms: f64,
    pub warm_lookup_p95_ms: f64,
    pub anchor_stable: bool,
    pub render_mode: String,
}

fn pct(vals: &[f64], q: f64) -> f64 {
    if vals.is_empty() {
        return 0.0;
    }
    let mut sv = vals.to_vec();
    sv.sort_by(f64::total_cmp);
    let pos = (((sv.len() - 1) as f64) * q).round_ties_even() as usize;
    round_even(sv[pos.min(sv.len() - 1)], 3)
}

pub fn evaluate_first_correct_file_at_k(cases: &[EvalCase], opts: &RetrieveOptions) -> EvalSummary {
    let (mut n_labeled, mut n_unreachable, mut n_budget) = (0usize, 0usize, 0usize);
    let (mut h1, mut h3, mut h5) = (0usize, 0usize, 0usize);
    let (mut cold_times, mut warm_times) = (Vec::new(), Vec::new());

    for case in cases {
        let target = canonicalize_rel_path(&case.target_path);
        let gold: HashSet<String> = case.gold_cochanged_paths.iter().map(|p| canonicalize_rel_path(p)).filter(|p| p != &target).collect();
        let avail: HashSet<String> = case.repo_files.keys().map(|p| canonicalize_rel_path(p)).filter(|p| p != &target).collect();
        let reachable: HashSet<String> = gold.intersection(&avail).cloned().collect();
        if reachable.is_empty() {
            n_unreachable += usize::from(!gold.is_empty());
            continue;
        }
        n_labeled += 1;
        let Ok(res_cold) = retrieve_callgraph_siblings(&case.repo_files, &target, &case.prefix, &case.suffix, opts, None, None) else { continue };
        cold_times.push(res_cold.cold_build_ms);
        if res_cold.status == "budget_exceeded" {
            n_budget += 1;
            continue;
        }
        let idx = build_repo_callgraph_index(&case.repo_files, &target, None);
        let Ok(res_warm) = retrieve_callgraph_siblings(&case.repo_files, &target, &case.prefix, &case.suffix, opts, None, idx.as_ref()) else { continue };
        warm_times.push(res_warm.lookup_ms);
        if let Some(rank) = res_warm.ranked_paths_all.iter().position(|rp| reachable.contains(rp)).map(|i| i + 1) {
            h1 += usize::from(rank <= 1);
            h3 += usize::from(rank <= 3);
            h5 += usize::from(rank <= 5);
        }
    }

    let denom = n_labeled.max(1) as f64;
    EvalSummary {
        n_cases_total: cases.len(),
        n_labeled_reachable: n_labeled,
        label_coverage: round_even(n_labeled as f64 / cases.len().max(1) as f64, 5),
        n_unreachable_added_only: n_unreachable,
        n_budget_exceeded: n_budget,
        fcf_at_1: round_even(h1 as f64 / denom, 5),
        fcf_at_3: round_even(h3 as f64 / denom, 5),
        fcf_at_5_diagnostic: round_even(h5 as f64 / denom, 5),
        cold_build_p50_ms: pct(&cold_times, 0.50),
        cold_build_p95_ms: pct(&cold_times, 0.95),
        warm_lookup_p50_ms: pct(&warm_times, 0.50),
        warm_lookup_p95_ms: pct(&warm_times, 0.95),
        anchor_stable: opts.anchor_stable,
        render_mode: opts.render_mode.as_str().to_string(),
    }
}
