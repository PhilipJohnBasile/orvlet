// SPDX-License-Identifier: Apache-2.0
// Pure-CPU integration tests for Tier 1 Inline FIM Rust Code-Retrieval Crate (#3328).

use std::collections::{BTreeMap, BTreeSet};
use std::ffi::{CStr, CString};
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::symlink;

use orvlet_fim_retriever::{
    ALLOWED_CALLGRAPH_GRAMMARS, DeterministicTestTokenizer, EvalCase, FIRST_SPECIAL_ID,
    FimTokenizer, FimTokenizerDialect, MAX_AST_NODES_PER_FILE, QWEN25_FIRST_SPECIAL_ID,
    QWEN25_TOK_FILE_SEP, QWEN25_TOK_FIM_MIDDLE, QWEN25_TOK_FIM_PREFIX, QWEN25_TOK_FIM_SUFFIX,
    QWEN25_TOK_REPO_NAME, QWEN25_VOCAB_SIZE, RenderMode, RetrieveOptions,
    build_repo_callgraph_index, evaluate_first_correct_file_at_k, load_repo_files_safe,
    neutralize_retrieved_text, orvlet_fim_retrieve_json, orvlet_fim_string_free,
    parse_file_ast_facts, resolve_callgraph_grammar, retrieve_callgraph_siblings,
};

fn sample_repo() -> BTreeMap<String, String> {
    BTreeMap::from([
        (
            "src/app.py".to_string(),
            "from src.ledger import compute_merkle_root\ndef main(items):\n    return compute_merkle_root(items)\n"
                .to_string(),
        ),
        (
            "src/ledger.py".to_string(),
            "def compute_merkle_root(leaves: list[bytes]) -> bytes:\n    '''Compute deterministic Merkle root.'''\n    return b''.join(leaves)\n"
                .to_string(),
        ),
        (
            "src/decoy_only.py".to_string(),
            "def secret_middle_canary_fn(x: int) -> int:\n    return x * 42\n".to_string(),
        ),
        (
            "src/generic_noise.py".to_string(),
            "class Noise:\n    def get(self): return 1\n    def run(self): return 2\n    def init(self): return 3\n    def toString(self): return 'x'\n"
                .to_string(),
        ),
        (
            "lib/util.py".to_string(),
            "from src.app import main\ndef helper_wrapper():\n    return main([])\n".to_string(),
        ),
    ])
}

#[test]
fn target_blind_and_canary_in_target_invariance() {
    let repo_a = sample_repo();
    let mut repo_b = repo_a.clone();
    repo_b.insert(
        "src/app.py".to_string(),
        "from src.decoy_only import secret_middle_canary_fn\ndef hidden_middle():\n    return secret_middle_canary_fn(99)\n"
            .to_string(),
    );
    let prefix = "from src.ledger import compute_merkle_root\ndef run_job(items):\n    ";
    let suffix = "\n    return out\n";

    for anchor_stable in [true, false] {
        for render_mode in [RenderMode::SignatureTruncate, RenderMode::AstCalleeExcerpts] {
            let opts = RetrieveOptions {
                anchor_stable,
                render_mode,
                ..Default::default()
            };
            let res_cold_a =
                retrieve_callgraph_siblings(&repo_a, "src/app.py", prefix, suffix, &opts, None, None)
                    .unwrap();
            let res_cold_b =
                retrieve_callgraph_siblings(&repo_b, "src/app.py", prefix, suffix, &opts, None, None)
                    .unwrap();
            assert_eq!(res_cold_a.siblings, res_cold_b.siblings);
            assert_eq!(res_cold_a.ranked_paths_all, res_cold_b.ranked_paths_all);
            assert_eq!(res_cold_a.packed_repo_context, res_cold_b.packed_repo_context);
            assert!(!res_cold_a.ranked_paths_all.iter().any(|p| p == "src/app.py"));

            let idx_a = build_repo_callgraph_index(&repo_a, "src/app.py", None).unwrap();
            let idx_b = build_repo_callgraph_index(&repo_b, "src/app.py", None).unwrap();
            let res_warm_a = retrieve_callgraph_siblings(
                &repo_a,
                "src/app.py",
                prefix,
                suffix,
                &opts,
                None,
                Some(&idx_a),
            )
            .unwrap();
            let res_warm_b = retrieve_callgraph_siblings(
                &repo_b,
                "src/app.py",
                prefix,
                suffix,
                &opts,
                None,
                Some(&idx_b),
            )
            .unwrap();
            assert_eq!(res_warm_a.siblings, res_cold_a.siblings);
            assert_eq!(res_warm_b.siblings, res_cold_a.siblings);
        }
    }
}

#[test]
fn anchor_stable_invariance_across_prefix_suffix_mutations() {
    let repo = sample_repo();
    let tok = DeterministicTestTokenizer::default();
    let opts = RetrieveOptions {
        anchor_stable: true,
        repo_name: "orvlet".to_string(),
        ..Default::default()
    };
    let base = retrieve_callgraph_siblings(
        &repo,
        "src/app.py",
        "def a():\n    compute_merkle_root([])\n",
        "\nreturn 1\n",
        &opts,
        Some(&tok),
        None,
    )
    .unwrap();
    let mutated = retrieve_callgraph_siblings(
        &repo,
        "src/app.py",
        "from src.decoy_only import secret_middle_canary_fn\nsecret_middle_canary_fn(1)\n",
        "\n# moved cursor anywhere else\n",
        &opts,
        Some(&tok),
        None,
    )
    .unwrap();
    assert_eq!(base.status, "ok");
    assert_eq!(mutated.status, "ok");
    assert_eq!(base.siblings, mutated.siblings);
    assert_eq!(base.ranked_paths_all, mutated.ranked_paths_all);
    assert_eq!(base.scores_by_path, mutated.scores_by_path);
    assert_eq!(base.packed_repo_context, mutated.packed_repo_context);
    assert_eq!(base.header_token_ids, mutated.header_token_ids);
}

#[test]
fn callgraph_cursor_mode_ranks_true_callee_and_orders_gdn_recency() {
    let repo = sample_repo();
    let prefix = "from src.ledger import compute_merkle_root\ndef process(xs):\n    x = obj.get(); obj.run(); obj.init(); obj.toString()\n    root = compute_merkle_root(xs)\n    ";
    let suffix = "\n    return root\n";
    let opts = RetrieveOptions {
        anchor_stable: false,
        render_mode: RenderMode::AstCalleeExcerpts,
        ..Default::default()
    };
    let res = retrieve_callgraph_siblings(&repo, "src/app.py", prefix, suffix, &opts, None, None)
        .unwrap();
    assert_eq!(res.status, "ok");
    assert_eq!(res.ranked_paths_all[0], "src/ledger.py");
    assert_eq!(res.siblings.last().unwrap().0, "src/ledger.py");
    assert!(res.siblings.last().unwrap().1.contains("compute_merkle_root"));
}

#[test]
fn ten_grammars_multibyte_and_error_descent() {
    let fixtures = [
        ("a.py", "# café 🚀\ndef calc_score(x: int) -> int:\n    return helper_fn(x)\n"),
        ("b.js", "const arrowBind = (x) => computeVal(x);\nfunction runAll() { return arrowBind(1); }\n"),
        ("c.ts", "export interface Token { id: number; }\nexport function parseTok(s: string): Token { return { id: 1 }; }\n"),
        ("d.tsx", "export const Card = () => <div>{renderBadge()}</div>;\n"),
        ("e.go", "package main\nfunc ComputeDigest(b []byte) int { return len(b) }\n"),
        ("f.rs", "pub struct Engine {}\nimpl Engine { pub fn verify_chain(&self) -> bool { true } }\n"),
        ("g.c", "static int *parse_frame(const char *buf, int n) { return 0; }\n"),
        ("h.cpp", "class Solver { public: int solve_grid(int n) { return n; } };\n"),
        ("i.java", "public class Router { public int routePath(String p) { return dispatch(p); } }\n"),
        ("j.swift", "func clampValue(from lower: Int, to upper: Int) -> Int { return max(lower, upper) }\n"),
    ];
    let mut seen: BTreeSet<&str> = BTreeSet::new();
    for (path, src) in fixtures {
        let (g, reason) = resolve_callgraph_grammar(path, src);
        assert_eq!(reason, "ok", "grammar failed for {path}");
        let g = g.unwrap();
        assert!(ALLOWED_CALLGRAPH_GRAMMARS.contains(&g));
        seen.insert(g);
        let facts = parse_file_ast_facts(path, src, MAX_AST_NODES_PER_FILE, None).unwrap();
        assert_eq!(facts.status, "ok");
        assert!(!facts.defs.is_empty(), "expected defs for {path}");
        for d in &facts.defs {
            assert!(d.start_b <= d.sig_end_b && d.sig_end_b <= d.end_b && d.end_b <= src.len());
        }
    }
    let expected: BTreeSet<&str> = ALLOWED_CALLGRAPH_GRAMMARS.iter().copied().collect();
    assert_eq!(seen, expected);

    let (g_unk, r_unk) = resolve_callgraph_grammar("notes.xyz", "hello");
    assert!(g_unk.is_none());
    assert_eq!(r_unk, "unsupported_extension");

    let broken_py = "def broken_fn(a, :\n    pass\n\ndef intact_sibling(x: int) -> int:\n    return x + 1\n";
    let facts_err = parse_file_ast_facts("err.py", broken_py, MAX_AST_NODES_PER_FILE, None).unwrap();
    let names: BTreeSet<&str> = facts_err.defs.iter().map(|d| d.short_name.as_str()).collect();
    assert!(names.contains("intact_sibling"));
    assert!(!names.contains("broken_fn"));

    // AST node cap triggers deterministic regex fallback
    let facts_fb = parse_file_ast_facts("a.py", fixtures[0].1, 3, None).unwrap();
    assert_eq!(facts_fb.status, "regex_fallback");
    assert!(facts_fb.defs.iter().any(|d| d.short_name == "calc_score"));
}

#[test]
fn security_symlinks_secrets_target_exclusion_and_sentinels() {
    assert_eq!(neutralize_retrieved_text("<｜fim▁begin｜>"), "< ｜fim▁begin｜>");
    let tmp = tempfile::tempdir().unwrap();
    let repo_dir = tmp.path().join("repo");
    fs::create_dir(&repo_dir).unwrap();
    let outside = tmp.path().join("outside_secret.py");
    fs::write(&outside, "def stolen(): return 'secret'\n").unwrap();

    fs::write(
        repo_dir.join("good.py"),
        "def safe_fn():\n    \"\"\"Doc <|fim_middle|><|endoftext|></think><filename>\"\"\"\n    return 1\n",
    )
    .unwrap();
    fs::write(repo_dir.join("target.py"), "def hidden_target(): pass\n").unwrap();
    fs::write(repo_dir.join(".env"), "API_KEY=123\n").unwrap();
    fs::write(repo_dir.join("server.pem"), "-----BEGIN PRIVATE KEY-----\n").unwrap();
    fs::write(repo_dir.join("id_rsa"), "ssh-key\n").unwrap();
    fs::write(repo_dir.join(".npmrc"), "//registry/:_authToken=abc\n").unwrap();
    fs::write(repo_dir.join("bundle.min.js"), "var a=1;".repeat(400) + "\n").unwrap();
    #[cfg(unix)]
    symlink(&outside, repo_dir.join("escape.py")).unwrap();
    #[cfg(windows)]
    {
        // Exercise Windows symlink-escape rejection when Developer Mode or SeCreateSymbolicLinkPrivilege is available.
        match std::os::windows::fs::symlink_file(&outside, repo_dir.join("escape.py")) {
            Ok(()) => {}
            Err(err) if err.raw_os_error() == Some(1314) => {}
            Err(err) => panic!("unexpected Windows symlink error: {err}"),
        }
    }

    let loaded = load_repo_files_safe(&repo_dir, Some("target.py"), 512);
    let keys: Vec<&String> = loaded.keys().collect();
    assert_eq!(keys, vec!["good.py"]);

    let tok = DeterministicTestTokenizer::default();
    let opts = RetrieveOptions {
        anchor_stable: false,
        render_mode: RenderMode::AstCalleeExcerpts,
        ..Default::default()
    };
    let res = retrieve_callgraph_siblings(&loaded, "target.py", "safe_fn()\n", "", &opts, Some(&tok), None)
        .unwrap();
    assert_eq!(res.status, "ok");
    assert_eq!(res.siblings.len(), 1);
    let (sp, sc) = &res.siblings[0];
    for marker in ["<|fim_middle|>", "<|endoftext|>", "</think>", "<filename>"] {
        assert!(!sc.contains(marker));
    }
    let encoded = tok.encode(&format!("{sp}\n{sc}\n"));
    assert!(encoded.iter().all(|&tid| tid < FIRST_SPECIAL_ID));
    assert!(!neutralize_retrieved_text("x = '<|fim_prefix|><|im_end|></tool_call>'").contains("<|fim_prefix|>"));
}

#[test]
fn deadline_budget_exceeded_and_eval_denominator() {
    let repo = sample_repo();
    let opts_zero = RetrieveOptions {
        deadline_ms: 0.0,
        ..Default::default()
    };
    let res = retrieve_callgraph_siblings(&repo, "src/app.py", "x = 1\n", "", &opts_zero, None, None)
        .unwrap();
    assert_eq!(res.status, "budget_exceeded");
    assert!(res.siblings.is_empty());
    assert!(res.ranked_paths_all.is_empty());

    let cases = vec![
        EvalCase {
            repo_files: repo.clone(),
            target_path: "src/app.py".to_string(),
            prefix: "from src.ledger import compute_merkle_root\ncompute_merkle_root([])\n".to_string(),
            suffix: String::new(),
            gold_cochanged_paths: vec!["src/app.py".to_string(), "src/ledger.py".to_string()],
        },
        EvalCase {
            repo_files: repo,
            target_path: "src/app.py".to_string(),
            prefix: "x = 1\n".to_string(),
            suffix: String::new(),
            gold_cochanged_paths: vec!["src/brand_new_file.py".to_string()],
        },
    ];
    let ev_ok = evaluate_first_correct_file_at_k(
        &cases,
        &RetrieveOptions {
            anchor_stable: false,
            deadline_ms: 2000.0,
            ..Default::default()
        },
    );
    assert_eq!(ev_ok.n_labeled_reachable, 1);
    assert_eq!(ev_ok.n_unreachable_added_only, 1);
    assert_eq!(ev_ok.fcf_at_1, 1.0);
    assert_eq!(ev_ok.fcf_at_3, 1.0);

    let ev_to = evaluate_first_correct_file_at_k(
        &cases,
        &RetrieveOptions {
            anchor_stable: false,
            deadline_ms: 0.0,
            ..Default::default()
        },
    );
    assert_eq!(ev_to.n_budget_exceeded, 1);
    assert_eq!(ev_to.fcf_at_1, 0.0);
}

#[test]
fn c_ffi_json_roundtrip_works_in_process() {
    let payload = serde_json::json!({
        "repo_files": sample_repo(),
        "target_path": "src/app.py",
        "prefix": "compute_merkle_root([])\n",
        "suffix": "",
        "options": {
            "anchor_stable": false,
            "render_mode": "ast_callee_excerpts",
            "repo_name": "demo",
            "use_deterministic_tokenizer": true
        }
    })
    .to_string();
    let c_req = CString::new(payload).unwrap();
    let raw_ptr = unsafe { orvlet_fim_retrieve_json(c_req.as_ptr()) };
    assert!(!raw_ptr.is_null());
    let json_str = unsafe { CStr::from_ptr(raw_ptr) }.to_str().unwrap().to_string();
    unsafe { orvlet_fim_string_free(raw_ptr) };
    let parsed: serde_json::Value = serde_json::from_str(&json_str).unwrap();
    assert_eq!(parsed["status"], "ok");
    assert_eq!(parsed["ranked_paths_all"][0], "src/ledger.py");
    assert!(parsed["packed_repo_context"]
        .as_str()
        .unwrap()
        .starts_with("<|repo_name|>demo\n<|file_sep|>"));
    assert!(parsed["header_token_ids"].is_array());
}

struct ForgedTokenTokenizer(u32);
impl FimTokenizer for ForgedTokenTokenizer {
    fn encode(&self, _text: &str) -> Vec<u32> {
        vec![self.0]
    }
    fn decode(&self, _ids: &[u32]) -> String {
        String::new()
    }
}

#[test]
fn wisp21_qwen25_coder_dialect_enforces_151643_bounds_and_ts_rust_swift_extraction() {
    let dialect = FimTokenizerDialect::Qwen25Coder;
    assert_eq!(dialect.first_special_id(), QWEN25_FIRST_SPECIAL_ID);
    assert_eq!(dialect.vocab_size(), QWEN25_VOCAB_SIZE);
    assert_eq!(dialect.tok_fim_prefix(), QWEN25_TOK_FIM_PREFIX);
    assert_eq!(dialect.tok_fim_middle(), QWEN25_TOK_FIM_MIDDLE);
    assert_eq!(dialect.tok_fim_suffix(), QWEN25_TOK_FIM_SUFFIX);
    assert_eq!(dialect.tok_repo_name(), QWEN25_TOK_REPO_NAME);
    assert_eq!(dialect.tok_file_sep(), QWEN25_TOK_FILE_SEP);

    let repo = BTreeMap::from([
        (
            "src/app.ts".to_string(),
            "export function targetHidden() { return 0; }\n".to_string(),
        ),
        (
            "src/contracts.ts".to_string(),
            "export interface LedgerEntry { id: string; }\nexport type VerificationState = 'ok' | 'fail';\nexport function verifyLedgerEntry(e: LedgerEntry): VerificationState {\n  // <|fim_prefix|><|fim_middle|><|endoftext|></think><|file_sep|>\n  return 'ok';\n}\n".to_string(),
        ),
        (
            "src/engine.rs".to_string(),
            "pub struct AnchorSlot { pub pos: usize }\npub trait PrefixCache { fn pin_anchor(&self) -> usize; }\npub fn resolve_anchor_slot(slot: &AnchorSlot) -> usize { slot.pos }\n".to_string(),
        ),
        (
            "src/bridge.swift".to_string(),
            "struct FIMRequest { let target: String }\nprotocol FIMRetriever { func fetchContext(for target: String) -> String }\nfunc formatRepoPrefix(from req: FIMRequest) -> String { return req.target }\n".to_string(),
        ),
    ]);

    // Verify AST extraction across TS interface/type, Rust pub struct/trait/fn, and Swift struct/protocol/func
    let ts_defs: BTreeSet<String> = parse_file_ast_facts("src/contracts.ts", &repo["src/contracts.ts"], MAX_AST_NODES_PER_FILE, None)
        .unwrap().defs.into_iter().map(|d| d.short_name).collect();
    assert!(ts_defs.contains("LedgerEntry") && ts_defs.contains("VerificationState") && ts_defs.contains("verifyLedgerEntry"));

    let rs_defs: BTreeSet<String> = parse_file_ast_facts("src/engine.rs", &repo["src/engine.rs"], MAX_AST_NODES_PER_FILE, None)
        .unwrap().defs.into_iter().map(|d| d.short_name).collect();
    assert!(rs_defs.contains("AnchorSlot") && rs_defs.contains("PrefixCache") && rs_defs.contains("resolve_anchor_slot"));

    let sw_defs: BTreeSet<String> = parse_file_ast_facts("src/bridge.swift", &repo["src/bridge.swift"], MAX_AST_NODES_PER_FILE, None)
        .unwrap().defs.into_iter().map(|d| d.short_name).collect();
    assert!(sw_defs.contains("FIMRequest") && sw_defs.contains("FIMRetriever") && sw_defs.contains("formatRepoPrefix"));

    // Anchor-0 retrieval in Wisp-2.1 (Qwen2.5-Coder) dialect via Rust API and C-FFI ("wisp_2_1" alias)
    let tok = DeterministicTestTokenizer::with_dialect(dialect);
    let opts = RetrieveOptions {
        anchor_stable: true,
        render_mode: RenderMode::SignatureTruncate,
        repo_name: "wisp21-repo".to_string(),
        tokenizer_dialect: dialect,
        use_deterministic_tokenizer: true,
        ..Default::default()
    };
    let res_a = retrieve_callgraph_siblings(&repo, "src/app.ts", "verifyLedgerEntry(x)\n", "", &opts, Some(&tok), None).unwrap();
    let res_b = retrieve_callgraph_siblings(&repo, "src/app.ts", "totally_different_cursor()\n", "other_suffix", &opts, Some(&tok), None).unwrap();
    assert_eq!(res_a.status, "ok");
    assert_eq!(res_a.tokenizer_dialect, "qwen25_coder");
    assert_eq!(res_a.packed_repo_context, res_b.packed_repo_context);
    assert_eq!(res_a.header_token_ids, res_b.header_token_ids);

    let hdr_ids = res_a.header_token_ids.as_ref().unwrap();
    assert_eq!(hdr_ids[0], QWEN25_TOK_REPO_NAME);
    assert!(hdr_ids.contains(&QWEN25_TOK_FILE_SEP));
    assert!(hdr_ids.iter().all(|&id| id < QWEN25_VOCAB_SIZE));
    for &id in hdr_ids {
        if id >= QWEN25_FIRST_SPECIAL_ID {
            assert!(id == QWEN25_TOK_REPO_NAME || id == QWEN25_TOK_FILE_SEP, "unexpected special id {id}");
        }
    }

    // Fail-closed guard rejects any non-structural payload ID >= 151_643 in Qwen25Coder mode, while 151_642 passes
    let forged = ForgedTokenTokenizer(QWEN25_FIRST_SPECIAL_ID);
    let err = retrieve_callgraph_siblings(&repo, "src/app.ts", "", "", &opts, Some(&forged), None).unwrap_err();
    assert!(err.contains("151643"));
    let boundary_ok = ForgedTokenTokenizer(QWEN25_FIRST_SPECIAL_ID - 1);
    assert!(retrieve_callgraph_siblings(&repo, "src/app.ts", "", "", &opts, Some(&boundary_ok), None).is_ok());

    // C-FFI roundtrip using `"wisp_2_1"` alias
    let ffi_payload = serde_json::json!({
        "repo_files": repo,
        "target_path": "src/app.ts",
        "prefix": "verifyLedgerEntry(item)\n",
        "suffix": "",
        "options": {
            "anchor_stable": true,
            "repo_name": "wisp21-repo",
            "tokenizer_dialect": "wisp_2_1",
            "use_deterministic_tokenizer": true
        }
    })
    .to_string();
    let c_req = CString::new(ffi_payload).unwrap();
    let raw_ptr = unsafe { orvlet_fim_retrieve_json(c_req.as_ptr()) };
    assert!(!raw_ptr.is_null());
    let json_str = unsafe { CStr::from_ptr(raw_ptr) }.to_str().unwrap().to_string();
    unsafe { orvlet_fim_string_free(raw_ptr) };
    let parsed: serde_json::Value = serde_json::from_str(&json_str).unwrap();
    assert_eq!(parsed["status"], "ok");
    assert_eq!(parsed["tokenizer_dialect"], "qwen25_coder");
    assert_eq!(parsed["header_token_ids"][0], QWEN25_TOK_REPO_NAME);
}

#[test]
fn tight_header_budget_preserves_highest_ranked_sibling() {
    let repo = sample_repo();
    let tok = DeterministicTestTokenizer::default();
    let mut opts = RetrieveOptions { max_siblings: 1, ..Default::default() };
    let query = |options: &RetrieveOptions| {
        retrieve_callgraph_siblings(&repo, "src/app.py", "", "", options, Some(&tok), None).unwrap()
    };
    let best = query(&opts);
    assert_eq!(best.siblings.len(), 1);
    opts.max_siblings = 3;
    assert!(query(&opts).siblings.len() > 1);
    opts.max_prompt_tokens = best.header_token_ids.unwrap().len() + 68;
    assert_eq!(query(&opts).siblings, best.siblings);
}
