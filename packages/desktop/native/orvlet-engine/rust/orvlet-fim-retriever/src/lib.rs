// SPDX-License-Identifier: Apache-2.0
// Tier 1 Inline FIM Rust Code-Retrieval Crate (specs/tier1-fim-rust-retrieval.md).

pub mod ast;
pub mod ffi;
pub mod rank;
pub mod security;

pub use ast::{
    CallSite, FileAstFacts, RepoCallGraphIndex, SymbolDef, build_repo_callgraph_index,
    extract_imports_from_text, get_ts_language, parse_file_ast_facts,
};
pub use ffi::{orvlet_fim_retrieve_json, orvlet_fim_string_free};
pub use rank::{
    DeterministicTestTokenizer, EvalCase, EvalSummary, FimTokenizer, RenderMode, RetrievalResult,
    RetrieveOptions, build_header_token_ids, build_header_token_ids_for_dialect,
    evaluate_first_correct_file_at_k, pack_qwen_repo_context_bytes, retrieve_callgraph_siblings,
};
pub use security::{
    ALLOWED_CALLGRAPH_GRAMMARS, FIRST_SPECIAL_ID, FimTokenizerDialect, GENERIC_METHOD_STOPLIST,
    MAX_AST_NODES_PER_FILE, MAX_FILE_BYTES, MAX_LINE_CHARS, QWEN3_VOCAB_SIZE,
    QWEN25_FIRST_SPECIAL_ID, QWEN25_TOK_FILE_SEP, QWEN25_TOK_FIM_MIDDLE, QWEN25_TOK_FIM_PREFIX,
    QWEN25_TOK_FIM_SUFFIX, QWEN25_TOK_REPO_NAME, QWEN25_VOCAB_SIZE, SKIP_DIRS, TOK_FILE_SEP,
    TOK_FIM_MIDDLE, TOK_FIM_PREFIX, TOK_FIM_SUFFIX, TOK_REPO_NAME, canonicalize_rel_path,
    detect_language_from_path, is_eligible_source_content, is_safe_repo_rel_path,
    load_repo_files_safe, neutralize_retrieved_text, path_proximity, resolve_callgraph_grammar,
    resolve_ts_grammar, signature_truncate,
};
