// SPDX-License-Identifier: Apache-2.0
// Iterative Tree-sitter AST extractor (10 allowlisted grammars) and offline repo call-graph index.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::LazyLock;
use std::time::Instant;

use regex::Regex;
use serde::{Deserialize, Serialize};
use tree_sitter::{Language, Node, Parser};

use crate::security::{
    MAX_AST_NODES_PER_FILE, canonicalize_rel_path, is_eligible_source_content,
    is_safe_repo_rel_path, neutralize_retrieved_text, py_basename, py_splitext,
    resolve_callgraph_grammar, slice_chars,
};

static REGEX_DEF_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^[ \t]*(?:export\s+)?(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:def|class|function|func|fn|struct|enum|interface|trait|type|protocol|actor)\s+([A-Za-z_][A-Za-z0-9_]*)").unwrap()
});
static REGEX_CALL_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:([A-Za-z_][A-Za-z0-9_]*)\s*(?:\.|::|->)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(").unwrap()
});
static IMPORT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?:^|\n)[ \t]*(?:from\s+([A-Za-z0-9_./]+)\s+import|import\s+(?:[A-Za-z0-9_*,\s{}]+\s+from\s+)?["']?([A-Za-z0-9_./@:-]+)["']?|use\s+([A-Za-z0-9_:]+)|#include\s+[<"]([A-Za-z0-9_./-]+)[>"])"#).unwrap()
});
static CALL_SPLIT_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:\.|::|->)").unwrap());
static GENERIC_TAIL_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]*>$").unwrap());
static IDENT_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*$").unwrap());

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SymbolDef {
    pub path: String,
    pub grammar: String,
    pub qualified_name: String,
    pub short_name: String,
    pub start_b: usize,
    pub sig_end_b: usize,
    pub end_b: usize,
    pub signature_text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CallSite {
    pub caller_def: String,
    pub callee_text: String,
    pub receiver_text: String,
    pub start_b: usize,
    pub end_b: usize,
    pub candidate_defs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileAstFacts {
    pub path: String,
    pub grammar: Option<String>,
    pub status: String,
    pub defs: Vec<SymbolDef>,
    pub calls: Vec<CallSite>,
    pub imports: BTreeSet<String>,
    pub ast_nodes_visited: usize,
    pub raw_text: String,
}

#[derive(Debug, Clone)]
pub struct RepoCallGraphIndex {
    pub files: BTreeMap<String, FileAstFacts>,
    pub defs_by_short: HashMap<String, Vec<SymbolDef>>,
    pub defs_by_qualified: HashMap<String, Vec<SymbolDef>>,
    pub symbol_idf: HashMap<String, f64>,
    pub in_degree_by_path: HashMap<String, f64>,
    pub build_ms: f64,
    pub excluded_target_path: String,
    pub anchor_imports: BTreeSet<String>,
    pub skipped_files: BTreeMap<String, String>,
}

pub fn get_ts_language(grammar: &str) -> Option<Language> {
    Some(match grammar {
        "python" => tree_sitter_python::LANGUAGE.into(),
        "javascript" => tree_sitter_javascript::LANGUAGE.into(),
        "typescript" => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
        "tsx" => tree_sitter_typescript::LANGUAGE_TSX.into(),
        "go" => tree_sitter_go::LANGUAGE.into(),
        "rust" => tree_sitter_rust::LANGUAGE.into(),
        "c" => tree_sitter_c::LANGUAGE.into(),
        "cpp" => tree_sitter_cpp::LANGUAGE.into(),
        "java" => tree_sitter_java::LANGUAGE.into(),
        "swift" => tree_sitter_swift::LANGUAGE.into(),
        _ => return None,
    })
}

fn is_def_node_type(kind: &str) -> bool {
    matches!(
        kind,
        "function_definition" | "class_definition" | "decorated_definition"
            | "function_declaration" | "generator_function_declaration" | "class_declaration"
            | "method_definition" | "interface_declaration" | "type_alias_declaration"
            | "enum_declaration" | "method_declaration" | "type_spec" | "function_item"
            | "struct_item" | "enum_item" | "trait_item" | "impl_item" | "type_item"
            | "struct_specifier" | "class_specifier" | "enum_specifier"
            | "constructor_declaration" | "protocol_declaration" | "init_declaration"
            | "variable_declarator" | "lexical_declaration"
    )
}

fn is_call_node_type(kind: &str) -> bool {
    matches!(
        kind,
        "call" | "call_expression" | "method_invocation" | "macro_invocation"
            | "new_expression" | "object_creation_expression"
    )
}

fn slice_utf8(raw: &[u8], start_b: usize, end_b: usize) -> String {
    let s = start_b.min(raw.len());
    String::from_utf8_lossy(&raw[s..end_b.min(raw.len()).max(s)]).into_owned()
}

fn node_text(raw: &[u8], node: Node<'_>) -> String {
    slice_utf8(raw, node.start_byte(), node.end_byte()).trim().to_string()
}

fn body_or_end(node: Node<'_>) -> usize {
    node.child_by_field_name("body").map(|b| b.start_byte()).unwrap_or(node.end_byte())
}

fn empty_facts(path: String, status: String, imports: BTreeSet<String>, raw_text: String) -> FileAstFacts {
    FileAstFacts {
        path,
        grammar: None,
        status,
        defs: Vec::new(),
        calls: Vec::new(),
        imports,
        ast_nodes_visited: 0,
        raw_text,
    }
}

fn node_intersects_error(node: Node<'_>) -> bool {
    if node.is_error() || node.is_missing() {
        return true;
    }
    if !node.has_error() {
        return false;
    }
    let (mut cur, mut visited_children, mut steps) = (node.walk(), false, 0usize);
    while steps < 512 {
        steps += 1;
        let n = cur.node();
        if !visited_children {
            if n.is_error() || n.is_missing() {
                return true;
            }
            if cur.goto_first_child() {
                visited_children = false;
                continue;
            }
        }
        if n.id() == node.id() {
            break;
        }
        if cur.goto_next_sibling() {
            visited_children = false;
            continue;
        }
        if !cur.goto_parent() {
            break;
        }
        visited_children = true;
    }
    false
}

fn extract_def_name_and_sig_end(node: Node<'_>, raw: &[u8], grammar: &str) -> Option<(String, usize)> {
    let ntype = node.kind();
    if matches!(ntype, "decorated_definition" | "lexical_declaration") {
        return None;
    }
    if ntype == "variable_declarator" {
        let val = node.child_by_field_name("value")?;
        if !matches!(val.kind(), "arrow_function" | "function_expression" | "function") {
            return None;
        }
        let name_node = node.child_by_field_name("name")?;
        if node_intersects_error(name_node) {
            return None;
        }
        let short = node_text(raw, name_node);
        return (!short.is_empty()).then(|| (short, body_or_end(val)));
    }
    if matches!(grammar, "c" | "cpp") && ntype == "function_definition" {
        let decl = node.child_by_field_name("declarator")?;
        if node_intersects_error(decl) {
            return None;
        }
        let (mut cur, mut name_text) = (Some(decl), String::new());
        for _ in 0..16 {
            let Some(c) = cur else { break };
            if matches!(c.kind(), "identifier" | "field_identifier" | "qualified_identifier" | "destructor_name") {
                name_text = node_text(raw, c);
                break;
            }
            if let Some(nxt) = c.child_by_field_name("declarator") {
                cur = Some(nxt);
                continue;
            }
            let mut w = c.walk();
            cur = c.named_children(&mut w).find(|ch| {
                matches!(
                    ch.kind(),
                    "function_declarator" | "pointer_declarator" | "reference_declarator"
                        | "identifier" | "field_identifier" | "qualified_identifier" | "destructor_name"
                )
            });
        }
        return (!name_text.is_empty()).then(|| (name_text, body_or_end(node)));
    }

    let mut name_node = node.child_by_field_name("name");
    if name_node.is_none() {
        if ntype == "init_declaration" {
            return Some(("init".to_string(), body_or_end(node)));
        }
        if ntype == "impl_item" {
            let tnode = node.child_by_field_name("type")?;
            return (!node_intersects_error(tnode)).then(|| (node_text(raw, tnode), body_or_end(node)));
        }
        let mut w = node.walk();
        name_node = node.named_children(&mut w).find(|ch| {
            matches!(
                ch.kind(),
                "simple_identifier" | "type_identifier" | "identifier"
                    | "field_identifier" | "property_identifier"
            )
        });
    }
    let name_node = name_node?;
    if node_intersects_error(name_node) {
        return None;
    }
    let short = node_text(raw, name_node);
    if short.is_empty() {
        return None;
    }

    let mut sig_end = node.end_byte();
    let mut found_body = false;
    for bfield in ["body", "consequence", "block"] {
        if let Some(body) = node.child_by_field_name(bfield)
            && body.start_byte() > node.start_byte()
        {
            sig_end = body.start_byte();
            found_body = true;
            break;
        }
    }
    if !found_body {
        let mut w = node.walk();
        for ch in node.named_children(&mut w) {
            if matches!(
                ch.kind(),
                "block" | "function_body" | "class_body" | "statement_block"
                    | "compound_statement" | "declaration_list" | "field_declaration_list"
                    | "enum_variant_list" | "interface_body" | "object_type"
            ) && ch.start_byte() > node.start_byte()
            {
                sig_end = ch.start_byte();
                break;
            }
        }
    }
    Some((short, sig_end))
}

fn extract_call_info(node: Node<'_>, raw: &[u8]) -> Option<(String, String)> {
    if node_intersects_error(node) {
        return None;
    }
    let ntype = node.kind();
    let mut fn_node = node.child_by_field_name("function");
    if fn_node.is_none() && ntype == "method_invocation" {
        let name = node.child_by_field_name("name")?;
        let recv = node.child_by_field_name("object").map(|o| node_text(raw, o)).unwrap_or_default();
        let callee = node_text(raw, name);
        return (!callee.is_empty()).then_some((recv, callee));
    }
    if fn_node.is_none() && ntype == "macro_invocation"
        && let Some(mac) = node.child_by_field_name("macro")
    {
        let txt = node_text(raw, mac);
        return (!txt.is_empty()).then_some((String::new(), txt));
    }
    if fn_node.is_none() && matches!(ntype, "new_expression" | "object_creation_expression")
        && let Some(ctor) = node.child_by_field_name("constructor").or_else(|| node.child_by_field_name("type"))
    {
        let txt = node_text(raw, ctor);
        return (!txt.is_empty()).then_some((String::new(), txt));
    }
    if fn_node.is_none() {
        let mut w = node.walk();
        fn_node = node.named_children(&mut w).find(|ch| {
            !matches!(ch.kind(), "call_suffix" | "value_arguments" | "argument_list" | "arguments")
        });
    }
    let full_txt = node_text(raw, fn_node?);
    if full_txt.is_empty() || full_txt.chars().count() > 160 {
        return None;
    }
    let parts: Vec<&str> = CALL_SPLIT_RE.split(&full_txt).map(str::trim).filter(|p| !p.is_empty()).collect();
    if parts.is_empty() {
        return None;
    }
    let callee = GENERIC_TAIL_RE.replace(parts[parts.len() - 1], "").trim().to_string();
    let recv = if parts.len() >= 2 {
        GENERIC_TAIL_RE.replace(parts[parts.len() - 2], "").trim().to_string()
    } else {
        String::new()
    };
    (!callee.is_empty() && IDENT_RE.is_match(&callee)).then_some((recv, callee))
}

pub fn extract_imports_from_text(text: &str) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    for caps in IMPORT_RE.captures_iter(slice_chars(text, 16_384)) {
        for gi in 1..=4 {
            let Some(m) = caps.get(gi) else { continue };
            let tok = m.as_str().replace("::", "/").replace('.', "/").trim_matches('/').to_lowercase();
            if !tok.is_empty() {
                let base = py_basename(&tok).to_string();
                out.insert(tok);
                if !base.is_empty() {
                    out.insert(base);
                }
            }
        }
    }
    out
}

fn extract_file_regex_fallback(path: &str, grammar: Option<&str>, text: &str) -> FileAstFacts {
    let mut defs = Vec::new();
    for caps in REGEX_DEF_RE.captures_iter(text) {
        let (Some(full), Some(short_m)) = (caps.get(0), caps.get(1)) else { continue };
        let short = short_m.as_str().to_string();
        let sb = full.start();
        let line_end = text[sb..].find('\n').map(|i| sb + i).unwrap_or(text.len());
        let raw_sig = neutralize_retrieved_text(text[sb..line_end].trim());
        defs.push(SymbolDef {
            path: path.to_string(),
            grammar: grammar.unwrap_or("unknown").to_string(),
            qualified_name: short.clone(),
            short_name: short,
            start_b: sb,
            sig_end_b: line_end,
            end_b: line_end,
            signature_text: slice_chars(&raw_sig, 320).to_string(),
        });
    }
    let calls = REGEX_CALL_RE
        .captures_iter(text)
        .filter_map(|caps| {
            let (full, callee_m) = (caps.get(0)?, caps.get(2)?);
            Some(CallSite {
                caller_def: "<module>".to_string(),
                callee_text: callee_m.as_str().to_string(),
                receiver_text: caps.get(1).map(|m| m.as_str().to_string()).unwrap_or_default(),
                start_b: full.start(),
                end_b: full.end(),
                candidate_defs: Vec::new(),
            })
        })
        .collect();
    FileAstFacts {
        path: path.to_string(),
        grammar: grammar.map(str::to_string),
        status: "regex_fallback".to_string(),
        defs,
        calls,
        imports: extract_imports_from_text(text),
        ast_nodes_visited: MAX_AST_NODES_PER_FILE,
        raw_text: text.to_string(),
    }
}

pub fn parse_file_ast_facts(
    path: &str,
    text: &str,
    max_ast_nodes: usize,
    deadline: Option<Instant>,
) -> Option<FileAstFacts> {
    let cpath = canonicalize_rel_path(path);
    let (ok_c, reason_c) = is_eligible_source_content(text);
    if !ok_c {
        return Some(empty_facts(cpath, format!("skipped:{reason_c}"), BTreeSet::new(), String::new()));
    }
    let (grammar_opt, g_reason) = resolve_callgraph_grammar(&cpath, text);
    let Some(grammar) = grammar_opt else {
        return Some(empty_facts(cpath, g_reason.to_string(), extract_imports_from_text(text), text.to_string()));
    };
    let mut parser = Parser::new();
    let Some(language) = get_ts_language(grammar).filter(|l| parser.set_language(l).is_ok()) else {
        return Some(empty_facts(cpath, "parser_unavailable".to_string(), extract_imports_from_text(text), text.to_string()));
    };
    let _ = language;
    let raw = text.as_bytes();
    let Some(tree) = parser.parse(raw, None) else {
        return Some(extract_file_regex_fallback(&cpath, Some(grammar), text));
    };

    let (mut defs, mut calls, mut enclosing_stack) = (Vec::new(), Vec::new(), Vec::<(usize, String)>::new());
    let (mut cursor, mut visited_children, mut nodes_visited) = (tree.root_node().walk(), false, 0usize);

    loop {
        let node = cursor.node();
        if !visited_children {
            nodes_visited += 1;
            if (nodes_visited & 255) == 0 && deadline.is_some_and(|dl| Instant::now() > dl) {
                return None;
            }
            if nodes_visited > max_ast_nodes {
                return Some(extract_file_regex_fallback(&cpath, Some(grammar), text));
            }
            while enclosing_stack.last().is_some_and(|&(eb, _)| node.start_byte() >= eb) {
                enclosing_stack.pop();
            }

            let ntype = node.kind();
            let is_err_or_missing = node.is_error() || node.is_missing();

            if !is_err_or_missing && is_def_node_type(ntype)
                && let Some((short, sig_end_b)) = extract_def_name_and_sig_end(node, raw, grammar)
            {
                let clamped_end = sig_end_b.min(node.end_byte());
                let sig_slice = slice_utf8(raw, node.start_byte(), clamped_end);
                let mut sig_ok = !node.is_error();
                if sig_ok && node.has_error() {
                    let mut w = node.walk();
                    sig_ok = !node.children(&mut w).any(|ch| ch.start_byte() < sig_end_b && node_intersects_error(ch));
                }
                if sig_ok && !sig_slice.trim().is_empty() {
                    let qual = if enclosing_stack.is_empty() {
                        short.clone()
                    } else {
                        let pfx: Vec<&str> = enclosing_stack.iter().map(|(_, s)| s.as_str()).collect();
                        format!("{}.{short}", pfx.join("."))
                    };
                    let mut sig_str = neutralize_retrieved_text(sig_slice.trim());
                    if sig_str.chars().count() > 360 {
                        sig_str = slice_chars(&sig_str, 360).trim_end().to_string();
                    }
                    defs.push(SymbolDef {
                        path: cpath.clone(),
                        grammar: grammar.to_string(),
                        qualified_name: qual,
                        short_name: short.clone(),
                        start_b: node.start_byte(),
                        sig_end_b: clamped_end,
                        end_b: node.end_byte(),
                        signature_text: sig_str,
                    });
                    enclosing_stack.push((node.end_byte(), short));
                }
            }

            if !is_err_or_missing && is_call_node_type(ntype)
                && let Some((recv, callee)) = extract_call_info(node, raw)
            {
                let caller_def = if enclosing_stack.is_empty() {
                    "<module>".to_string()
                } else {
                    enclosing_stack.iter().map(|(_, s)| s.as_str()).collect::<Vec<_>>().join(".")
                };
                calls.push(CallSite {
                    caller_def,
                    callee_text: callee,
                    receiver_text: recv,
                    start_b: node.start_byte(),
                    end_b: node.end_byte(),
                    candidate_defs: Vec::new(),
                });
            }

            if cursor.goto_first_child() {
                visited_children = false;
                continue;
            }
        }
        if cursor.goto_next_sibling() {
            visited_children = false;
            continue;
        }
        if !cursor.goto_parent() {
            break;
        }
        visited_children = true;
    }

    Some(FileAstFacts {
        path: cpath,
        grammar: Some(grammar.to_string()),
        status: "ok".to_string(),
        defs,
        calls,
        imports: extract_imports_from_text(text),
        ast_nodes_visited: nodes_visited,
        raw_text: text.to_string(),
    })
}

pub fn build_repo_callgraph_index(
    repo_files: &BTreeMap<String, String>,
    exclude_target_path: &str,
    deadline: Option<Instant>,
) -> Option<RepoCallGraphIndex> {
    let t0 = Instant::now();
    let target_canon = canonicalize_rel_path(exclude_target_path);
    let (mut files, mut skipped_files) = (BTreeMap::new(), BTreeMap::new());

    let mut raw_keys: Vec<&String> = repo_files.keys().collect();
    raw_keys.sort_by(|a, b| {
        canonicalize_rel_path(a).as_bytes().cmp(canonicalize_rel_path(b).as_bytes()).then_with(|| a.as_bytes().cmp(b.as_bytes()))
    });

    let (mut ordered, mut seen) = (Vec::new(), HashSet::new());
    for raw_path in raw_keys {
        let cpath = canonicalize_rel_path(raw_path);
        if cpath.is_empty() || cpath == target_canon || !seen.insert(cpath.clone()) {
            continue;
        }
        let (ok_p, reason_p) = is_safe_repo_rel_path(&cpath);
        if !ok_p {
            skipped_files.insert(cpath, reason_p.to_string());
            continue;
        }
        ordered.push((cpath, repo_files[raw_path].as_str()));
    }

    for (cpath, content) in ordered {
        if deadline.is_some_and(|dl| Instant::now() > dl) {
            return None;
        }
        let facts = parse_file_ast_facts(&cpath, content, MAX_AST_NODES_PER_FILE, deadline)?;
        if facts.status.starts_with("skipped:") {
            skipped_files.insert(cpath, facts.status);
            continue;
        }
        files.insert(cpath, facts);
    }

    Some(link_repo_facts(files, skipped_files, target_canon, t0))
}

pub(crate) fn link_repo_facts(
    mut files: BTreeMap<String, FileAstFacts>,
    skipped_files: BTreeMap<String, String>,
    target_canon: String,
    t0: Instant,
) -> RepoCallGraphIndex {
    let (mut defs_by_short, mut defs_by_qualified): (HashMap<String, Vec<SymbolDef>>, HashMap<String, Vec<SymbolDef>>) =
        (HashMap::new(), HashMap::new());
    for facts in files.values() {
        for d in &facts.defs {
            defs_by_short.entry(d.short_name.clone()).or_default().push(d.clone());
            defs_by_qualified.entry(d.qualified_name.clone()).or_default().push(d.clone());
        }
    }
    let n_files = files.len().max(1) as f64;
    let mut file_freq: HashMap<String, usize> = HashMap::new();
    for facts in files.values() {
        for nm in facts.defs.iter().map(|d| d.short_name.as_str()).collect::<HashSet<_>>() {
            *file_freq.entry(nm.to_string()).or_default() += 1;
        }
    }
    let symbol_idf: HashMap<String, f64> = file_freq
        .into_iter()
        .map(|(nm, df)| (nm, ((n_files + 1.0) / (df as f64 + 0.5)).ln() + 1.0))
        .collect();

    let mut in_degree_by_path: HashMap<String, f64> = HashMap::new();
    for (cpath, facts) in &mut files {
        for cs in &mut facts.calls {
            let mut cand_ids: BTreeSet<String> = BTreeSet::new();
            if let Some(cands) = defs_by_short.get(&cs.callee_text) {
                for d in cands.iter().filter(|d| &d.path != cpath) {
                    if !cs.receiver_text.is_empty() {
                        let stem = py_splitext(py_basename(&d.path)).0.to_lowercase();
                        let q_parts: Vec<&str> = d.qualified_name.split('.').collect();
                        let parent_hit = q_parts.len() > 1 && q_parts[..q_parts.len() - 1].contains(&cs.receiver_text.as_str());
                        if cs.receiver_text.to_lowercase() == stem || parent_hit {
                            cand_ids.insert(format!("{}::{}", d.path, d.qualified_name));
                            *in_degree_by_path.entry(d.path.clone()).or_default() += 1.0;
                        }
                    } else {
                        cand_ids.insert(format!("{}::{}", d.path, d.qualified_name));
                        *in_degree_by_path.entry(d.path.clone()).or_default() += 0.35;
                    }
                }
            }
            cs.candidate_defs = cand_ids.into_iter().collect();
        }
    }

    RepoCallGraphIndex {
        files,
        defs_by_short,
        defs_by_qualified,
        symbol_idf,
        in_degree_by_path,
        build_ms: t0.elapsed().as_secs_f64() * 1000.0,
        excluded_target_path: target_canon,
        anchor_imports: BTreeSet::new(),
        skipped_files,
    }
}
