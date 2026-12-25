// SPDX-License-Identifier: Apache-2.0
// Pure-CPU CLI harness for CI bit-exact parity and warm-lookup latency benchmarking.

use std::collections::BTreeMap;
use std::io::{self, Read};
use std::path::Path;
use std::process;

use serde::Deserialize;
use serde::de::DeserializeOwned;

use orvlet_fim_retriever::{
    DeterministicTestTokenizer, EvalCase, FimTokenizer, MAX_AST_NODES_PER_FILE, RetrieveOptions,
    build_repo_callgraph_index, evaluate_first_correct_file_at_k, load_repo_files_safe,
    parse_file_ast_facts, retrieve_callgraph_siblings,
};

#[derive(Deserialize)]
struct RetrieveReq {
    repo_files: BTreeMap<String, String>,
    target_path: String,
    #[serde(default)]
    prefix: String,
    #[serde(default)]
    suffix: String,
    #[serde(default)]
    options: RetrieveOptions,
    #[serde(default)]
    warm_iterations: usize,
}

#[derive(Deserialize)]
struct LoadSafeReq {
    repo_root: String,
    exclude_target_path: Option<String>,
    #[serde(default = "default_max_files")]
    max_files: usize,
}
fn default_max_files() -> usize { 512 }

#[derive(Deserialize)]
struct ParseReq {
    path: String,
    text: String,
    #[serde(default = "default_max_nodes")]
    max_ast_nodes: usize,
}
fn default_max_nodes() -> usize { MAX_AST_NODES_PER_FILE }

#[derive(Deserialize)]
struct EvalReq {
    cases: Vec<EvalCase>,
    #[serde(default)]
    options: RetrieveOptions,
}

fn parse_req<T: DeserializeOwned>(payload: &str, label: &str) -> T {
    serde_json::from_str(payload).unwrap_or_else(|e| {
        eprintln!("invalid {label} request: {e}");
        process::exit(2);
    })
}

fn main() {
    let cmd = std::env::args().nth(1).unwrap_or_else(|| "retrieve".to_string());
    let mut payload = String::new();
    let _ = io::stdin().read_to_string(&mut payload);

    match cmd.as_str() {
        "retrieve" => {
            let req: RetrieveReq = parse_req(&payload, "retrieve");
            let det = DeterministicTestTokenizer::with_dialect(req.options.tokenizer_dialect);
            let tok: Option<&dyn FimTokenizer> = req.options.use_deterministic_tokenizer.then_some(&det as &dyn FimTokenizer);
            match retrieve_callgraph_siblings(&req.repo_files, &req.target_path, &req.prefix, &req.suffix, &req.options, tok, None) {
                Ok(res) => println!("{}", serde_json::to_string(&res).unwrap()),
                Err(err) => { eprintln!("{err}"); process::exit(1); }
            }
        }
        "bench" => {
            let req: RetrieveReq = parse_req(&payload, "bench");
            let det = DeterministicTestTokenizer::with_dialect(req.options.tokenizer_dialect);
            let tok: Option<&dyn FimTokenizer> = req.options.use_deterministic_tokenizer.then_some(&det as &dyn FimTokenizer);
            let idx = build_repo_callgraph_index(&req.repo_files, &req.target_path, None)
                .unwrap_or_else(|| { eprintln!("index build failed"); process::exit(1); });
            let iters = req.warm_iterations.max(1);
            let (mut times, mut last_res) = (Vec::with_capacity(iters), None);
            for _ in 0..iters {
                let res = retrieve_callgraph_siblings(&req.repo_files, &req.target_path, &req.prefix, &req.suffix, &req.options, tok, Some(&idx))
                    .unwrap_or_else(|e| { eprintln!("{e}"); process::exit(1); });
                times.push(res.lookup_ms);
                last_res = Some(res);
            }
            times.sort_by(f64::total_cmp);
            let p50 = times[times.len() / 2];
            let p95 = times[((times.len() - 1) as f64 * 0.95).round() as usize];
            println!(
                "{}",
                serde_json::json!({
                    "cold_build_ms": idx.build_ms,
                    "iterations": iters,
                    "warm_p50_ms": p50,
                    "warm_p95_ms": p95,
                    "warm_max_ms": *times.last().unwrap_or(&0.0),
                    "result": last_res,
                })
            );
        }
        "load-safe" => {
            let req: LoadSafeReq = parse_req(&payload, "load-safe");
            println!("{}", serde_json::to_string(&load_repo_files_safe(Path::new(&req.repo_root), req.exclude_target_path.as_deref(), req.max_files)).unwrap());
        }
        "parse" => {
            let req: ParseReq = parse_req(&payload, "parse");
            println!("{}", serde_json::to_string(&parse_file_ast_facts(&req.path, &req.text, req.max_ast_nodes, None)).unwrap());
        }
        "eval" => {
            let req: EvalReq = parse_req(&payload, "eval");
            println!("{}", serde_json::to_string(&evaluate_first_correct_file_at_k(&req.cases, &req.options)).unwrap());
        }
        other => { eprintln!("unknown command: {other}"); process::exit(2); }
    }
}
