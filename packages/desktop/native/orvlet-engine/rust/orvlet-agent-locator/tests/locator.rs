// SPDX-License-Identifier: Apache-2.0
// Pure-CPU integration tests for Tier 2 out-of-tree SQLite WAL + FTS5 + Tree-sitter locator (#3329).

use std::fs;

use orvlet_agent_locator::{
    LocateMode, assert_out_of_tree, index_repository, locate_in_index, open_index_db,
};

#[test]
fn refuses_repo_local_index_poisoning_and_leaves_repo_clean() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(repo.join("src")).unwrap();
    fs::write(repo.join("src/main.py"), "def run_server():\n    return 1\n").unwrap();

    // Passing a db_path inside repo_root must fail closed
    let bad_db = repo.join(".codegraph/index.sqlite");
    let err = assert_out_of_tree(&repo, &bad_db).unwrap_err();
    assert!(err.contains("repo_local_index_poisoning_refused"));
    assert!(index_repository(&repo, &bad_db, 100).is_err());
    assert!(!repo.join(".codegraph").exists());

    // Valid out-of-tree db_path succeeds and uses WAL mode
    let good_db = tmp.path().join("cache/orvlet-tier2.sqlite");
    let stats = index_repository(&repo, &good_db, 100).unwrap();
    assert_eq!(stats.files_total, 1);
    assert_eq!(stats.files_indexed, 1);
    let conn = open_index_db(&good_db).unwrap();
    let mode: String = conn
        .query_row("PRAGMA journal_mode", [], |r| r.get(0))
        .unwrap();
    assert_eq!(mode.to_lowercase(), "wal");
    // Repo directory contains ONLY src/ (no index files created inside repo)
    let entries: Vec<String> = fs::read_dir(&repo)
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(entries, vec!["src"]);
}

#[test]
fn incremental_sync_handles_unchanged_modified_and_deleted_files() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(repo.join("src")).unwrap();
    fs::write(repo.join("src/alpha.py"), "def compute_alpha():\n    return 1\n").unwrap();
    fs::write(repo.join("src/beta.py"), "def compute_beta():\n    return 2\n").unwrap();
    let db = tmp.path().join("out/index.sqlite");

    let s1 = index_repository(&repo, &db, 100).unwrap();
    assert_eq!((s1.files_indexed, s1.files_unchanged, s1.files_deleted), (2, 0, 0));

    let s2 = index_repository(&repo, &db, 100).unwrap();
    assert_eq!((s2.files_indexed, s2.files_unchanged, s2.files_deleted), (0, 2, 0));

    fs::write(repo.join("src/alpha.py"), "def compute_alpha_v2():\n    return 9\n").unwrap();
    fs::remove_file(repo.join("src/beta.py")).unwrap();

    let s3 = index_repository(&repo, &db, 100).unwrap();
    assert_eq!((s3.files_indexed, s3.files_unchanged, s3.files_deleted), (1, 0, 1));
    assert_eq!(s3.files_total, 1);

    let res = locate_in_index(&db, "compute_beta", 5, LocateMode::HybridGraph).unwrap();
    assert!(res.hits.is_empty());
    let res2 = locate_in_index(&db, "compute_alpha_v2", 5, LocateMode::HybridGraph).unwrap();
    assert_eq!(res2.hits[0].path, "src/alpha.py");
}

#[test]
fn hybrid_graph_recovers_multihop_callee_missed_by_bm25_symbol_baseline() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("repo");
    fs::create_dir_all(repo.join("src")).unwrap();

    // Entry point mentions user-facing concept "invoice_settlement" and delegates to low-level helper `reconcile_buckets`
    fs::write(
        repo.join("src/settlement_handler.py"),
        "from src.bucket_math import reconcile_buckets\ndef process_invoice_settlement(txns):\n    return reconcile_buckets(txns)\n",
    )
    .unwrap();
    // Target buggy helper has ZERO mention of "invoice" or "settlement" — only reachable via import + call edge!
    fs::write(
        repo.join("src/bucket_math.py"),
        "def reconcile_buckets(rows):\n    return sum(rows)\n",
    )
    .unwrap();
    fs::write(
        repo.join("src/unrelated.py"),
        "def render_banner():\n    return 'hello'\n",
    )
    .unwrap();

    let db = tmp.path().join("cache/loc.sqlite");
    let stats = index_repository(&repo, &db, 100).unwrap();
    assert_eq!(stats.files_total, 3);
    assert!(stats.edges_total >= 2);

    let baseline = locate_in_index(
        &db,
        "process_invoice_settlement rounding bug",
        5,
        LocateMode::Bm25SymbolBaseline,
    )
    .unwrap();
    let hybrid = locate_in_index(
        &db,
        "process_invoice_settlement rounding bug",
        5,
        LocateMode::HybridGraph,
    )
    .unwrap();

    assert!(!baseline.hits.iter().any(|h| h.path == "src/bucket_math.py"));
    assert!(hybrid.hits.iter().any(|h| h.path == "src/bucket_math.py" && h.graph_score > 0.0));
}

#[test]
fn over_cap_scan_preserves_previous_index() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    std::fs::create_dir(&repo).unwrap();
    let db = temp.path().join("index.sqlite");
    std::fs::write(repo.join("a.py"), "def original(): pass").unwrap();
    orvlet_agent_locator::index_repository(&repo, &db, 1).unwrap();
    std::fs::write(repo.join("b.py"), "def other(): pass").unwrap();
    assert!(orvlet_agent_locator::index_repository(&repo, &db, 1).unwrap_err().contains("file_limit"));
    let conn = orvlet_agent_locator::open_index_db(&db).unwrap();
    let path: String = conn.query_row("SELECT path FROM files", [], |r| r.get(0)).unwrap();
    assert_eq!(path, "a.py");
}

#[test]
fn cli_workspace_address_isolates_identities_and_refuses_ambiguous_or_relative_paths() {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let bin = env!("CARGO_BIN_EXE_orvlet-agent-locator");
    let run_cli = |cmd: &str, payload: &str| {
        let mut child = Command::new(bin)
            .arg(cmd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.as_mut().unwrap().write_all(payload.as_bytes()).unwrap();
        child.wait_with_output().unwrap()
    };

    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    let cache = temp.path().join("cache");
    fs::create_dir_all(repo.join("src")).unwrap();
    fs::create_dir_all(&cache).unwrap();
    fs::write(repo.join("src/a.py"), "def alpha_unique(): return 1\n").unwrap();

    // Workspace identity A indexes cleanly into out-of-tree hashed sqlite file.
    let payload_a = serde_json::json!({
        "repo_root": repo,
        "workspace": {
            "workspace_path": repo,
            "cache_directory": cache,
            "workspace_identity": "remote-host-a:/repo",
            "remote_session_id": "sess-1"
        }
    })
    .to_string();
    let out_a = run_cli("index", &payload_a);
    assert!(out_a.status.success(), "stderr: {}", String::from_utf8_lossy(&out_a.stderr));

    // Locate against same workspace + session finds alpha_unique.
    let loc_a = serde_json::json!({
        "workspace": {
            "workspace_path": repo,
            "cache_directory": cache,
            "workspace_identity": "remote-host-a:/repo",
            "remote_session_id": "sess-1"
        },
        "query": "alpha_unique"
    })
    .to_string();
    let out_loc_a = run_cli("locate", &loc_a);
    assert!(out_loc_a.status.success());
    assert!(String::from_utf8_lossy(&out_loc_a.stdout).contains("src/a.py"));

    // Different remote_session_id on same filesystem path hashes to a distinct DB (no cross-session merge).
    let loc_b = serde_json::json!({
        "workspace": {
            "workspace_path": repo,
            "cache_directory": cache,
            "workspace_identity": "remote-host-a:/repo",
            "remote_session_id": "sess-2"
        },
        "query": "alpha_unique"
    })
    .to_string();
    let out_loc_b = run_cli("locate", &loc_b);
    assert!(out_loc_b.status.success());
    let parsed_b: serde_json::Value = serde_json::from_slice(&out_loc_b.stdout).unwrap();
    assert_eq!(parsed_b["hits"].as_array().unwrap().len(), 0);

    // Providing both db_path and workspace fails closed with exit 2.
    let both = serde_json::json!({
        "repo_root": repo,
        "db_path": cache.join("explicit.sqlite"),
        "workspace": { "workspace_path": repo, "cache_directory": cache }
    })
    .to_string();
    assert_eq!(run_cli("index", &both).status.code(), Some(2));
}
