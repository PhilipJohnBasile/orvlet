// SPDX-License-Identifier: Apache-2.0
// Minimal C ABI for in-process OrvletEngine calls (zero MCP on hot path).

use std::collections::BTreeMap;
use std::sync::RwLock;
use std::time::Instant;
use crate::ast::{RepoCallGraphIndex, build_repo_callgraph_index, extract_imports_from_text, link_repo_facts};
use crate::security::{canonicalize_rel_path, is_safe_repo_rel_path};
use std::ffi::{CStr, CString, c_char};

use serde::Deserialize;

use crate::rank::{
    DeterministicTestTokenizer, FimTokenizer, RetrieveOptions, retrieve_callgraph_siblings,
};

#[derive(Debug, Deserialize)]
struct FfiRetrieveRequest {
    repo_files: BTreeMap<String, String>,
    target_path: String,
    #[serde(default)]
    prefix: String,
    #[serde(default)]
    suffix: String,
    #[serde(default)]
    options: RetrieveOptions,
}

fn c_string_result(json: String) -> *mut c_char {
    CString::new(json)
        .unwrap_or_else(|_| CString::new(r#"{"error":"nul_in_json"}"#).unwrap())
        .into_raw()
}

/// Execute Tier 1 inline FIM retrieval from a UTF-8 JSON request payload.
/// Caller must release the returned pointer via `orvlet_fim_string_free`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn orvlet_fim_retrieve_json(req_json: *const c_char) -> *mut c_char {
    if req_json.is_null() {
        return c_string_result(r#"{"error":"null_request"}"#.to_string());
    }
    let Ok(input) = unsafe { CStr::from_ptr(req_json) }.to_str() else {
        return c_string_result(r#"{"error":"invalid_utf8"}"#.to_string());
    };
    let req: FfiRetrieveRequest = match serde_json::from_str(input) {
        Ok(r) => r,
        Err(e) => {
            return c_string_result(serde_json::json!({ "error": e.to_string() }).to_string());
        }
    };
    query(&req.repo_files, &req.target_path, &req.prefix, &req.suffix, &req.options, None)
}

fn query(files: &BTreeMap<String, String>, target: &str, prefix: &str, suffix: &str,
         options: &RetrieveOptions, index: Option<&RepoCallGraphIndex>) -> *mut c_char {
    let det_tok = DeterministicTestTokenizer::with_dialect(options.tokenizer_dialect);
    let tok: Option<&dyn FimTokenizer> = if options.use_deterministic_tokenizer {
        Some(&det_tok)
    } else {
        None
    };
    match retrieve_callgraph_siblings(
        files, target, prefix, suffix, options, tok, index,
    ) {
        Ok(res) => c_string_result(serde_json::to_string(&res).unwrap_or_default()),
        Err(err) => c_string_result(serde_json::json!({ "error": err }).to_string()),
    }
}

/// Free a string previously returned by `orvlet_fim_retrieve_json`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn orvlet_fim_string_free(ptr: *mut c_char) {
    if !ptr.is_null() {
        let _ = unsafe { CString::from_raw(ptr) };
    }
}

/// An editor owns the allocation. Readers share a revision and updates commit under a write lock.
pub struct FimIndex(RwLock<RepoCallGraphIndex>);

#[unsafe(no_mangle)]
pub unsafe extern "C" fn orvlet_fim_index_new(target: *const c_char, visible_prefix: *const c_char) -> *mut FimIndex {
    if target.is_null() || visible_prefix.is_null() { return std::ptr::null_mut(); }
    let Ok(target) = unsafe { CStr::from_ptr(target) }.to_str() else { return std::ptr::null_mut() };
    if !is_safe_repo_rel_path(target).0 || canonicalize_rel_path(target) != target {
        return std::ptr::null_mut();
    }
    let Ok(prefix) = unsafe { CStr::from_ptr(visible_prefix) }.to_str() else { return std::ptr::null_mut() };
    let Some(mut index) = build_repo_callgraph_index(&BTreeMap::new(), target, None) else {
        return std::ptr::null_mut();
    };
    index.anchor_imports = extract_imports_from_text(prefix);
    Box::into_raw(Box::new(FimIndex(RwLock::new(index))))
}

fn json_input<T: serde::de::DeserializeOwned>(ptr: *const c_char) -> Option<T> {
    if ptr.is_null() { return None; }
    serde_json::from_slice(unsafe { CStr::from_ptr(ptr) }.to_bytes()).ok()
}

/// A JSON object maps canonical paths to their replacement text or null for deletion.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn orvlet_fim_index_update(index: *const FimIndex, json: *const c_char) -> bool {
    let Some(index) = (unsafe { index.as_ref() }) else { return false };
    let Some(changes) = json_input::<BTreeMap<String, Option<String>>>(json) else { return false };
    if changes.keys().any(|p| canonicalize_rel_path(p) != *p || !is_safe_repo_rel_path(p).0) {
        return false;
    }
    let Ok(mut current) = index.0.write() else { return false };
    let start = Instant::now();
    let replacements = changes.iter().filter_map(|(path, body)| {
        body.as_ref().map(|s| (path.clone(), s.clone()))
    }).collect();
    let target = current.excluded_target_path.clone();
    let Some(changed) = build_repo_callgraph_index(&replacements, &target, None) else { return false };
    for path in changes.keys() {
        current.files.remove(path);
        current.skipped_files.remove(path);
    }
    let mut files = std::mem::take(&mut current.files);
    let mut skipped = std::mem::take(&mut current.skipped_files);
    files.extend(changed.files);
    skipped.extend(changed.skipped_files);
    let mut next = link_repo_facts(files, skipped, target, start);
    next.anchor_imports = std::mem::take(&mut current.anchor_imports);
    *current = next;
    true
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IndexQuery {
    prefix: String,
    suffix: String,
    #[serde(default)]
    options: RetrieveOptions,
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn orvlet_fim_index_query(index: *const FimIndex, json: *const c_char) -> *mut c_char {
    let Some(index) = (unsafe { index.as_ref() }) else {
        return c_string_result(r#"{"error":"null_index"}"#.into());
    };
    let Some(request) = json_input::<IndexQuery>(json) else {
        return c_string_result(r#"{"error":"invalid_query"}"#.into());
    };
    let Ok(current) = index.0.read() else {
        return c_string_result(r#"{"error":"index_unavailable"}"#.into());
    };
    query(&BTreeMap::new(), &current.excluded_target_path, &request.prefix, &request.suffix,
          &request.options, Some(&current))
}

/// The owner must finish all readers and writers before releasing the handle once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn orvlet_fim_index_free(ptr: *mut FimIndex) {
    if !ptr.is_null() { drop(unsafe { Box::from_raw(ptr) }); }
}
