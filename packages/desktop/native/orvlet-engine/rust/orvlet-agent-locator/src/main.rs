// SPDX-License-Identifier: Apache-2.0
// Pure-CPU CLI harness for Tier 2 out-of-tree agent code localization and latency benchmarking.

use std::io::{self, Read};
use std::path::{Path, PathBuf};
use sha2::{Digest, Sha256};
use std::process;

use orvlet_agent_locator::{
    LocateMode, index_repository, locate_in_index, locate_with_conn, open_index_db,
};
use serde::Deserialize;
use serde::de::DeserializeOwned;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Workspace {
    workspace_path: PathBuf,
    cache_directory: PathBuf,
    workspace_identity: Option<String>,
    remote_session_id: Option<String>,
}

#[derive(Deserialize)]
struct IndexAddress {
    db_path: Option<PathBuf>,
    workspace: Option<Workspace>,
}

impl IndexAddress {
    fn resolve(&self, indexing: Option<&Path>) -> Result<PathBuf, String> {
        match (&self.db_path, &self.workspace) {
            (Some(path), None) => Ok(path.clone()),
            (None, Some(w)) => {
                if !w.workspace_path.is_absolute() || !w.cache_directory.is_absolute()
                    || w.cache_directory.components().any(|c| c == std::path::Component::ParentDir)
                {
                    return Err("workspace paths must be absolute and the cache path must be normalized".into());
                }
                if let Some(root) = indexing && root != w.workspace_path {
                    return Err("index root differs from the addressed workspace".into());
                }
                let identity = w.workspace_identity.as_deref().map(str::trim).filter(|s| !s.is_empty())
                    .unwrap_or(w.workspace_path.to_str().ok_or("invalid workspace path")?);
                let session = w.remote_session_id.as_deref().unwrap_or("");
                let bytes = serde_json::to_vec(&(identity, session)).map_err(|e| e.to_string())?;
                let db = w.cache_directory.join(format!("{:x}.sqlite", Sha256::digest(bytes)));
                orvlet_agent_locator::assert_out_of_tree(&w.workspace_path, &db)?;
                Ok(db)
            }
            _ => Err("supply exactly one workspace or db_path".into()),
        }
    }
}

fn database(address: &IndexAddress, indexing: Option<&Path>) -> PathBuf {
    address.resolve(indexing).unwrap_or_else(|message| {
        eprintln!("{message}");
        process::exit(2);
    })
}

#[derive(Deserialize)]
struct IndexReq {
    repo_root: String,
    #[serde(flatten)]
    address: IndexAddress,
    #[serde(default = "default_max_files")]
    max_files: usize,
}
fn default_max_files() -> usize {
    4096
}

#[derive(Deserialize)]
struct LocateReq {
    #[serde(flatten)]
    address: IndexAddress,
    query: String,
    #[serde(default = "default_limit")]
    limit: usize,
    #[serde(default)]
    mode: LocateMode,
    #[serde(default)]
    warm_iterations: usize,
}
fn default_limit() -> usize {
    10
}

fn parse_req<T: DeserializeOwned>(payload: &str, label: &str) -> T {
    serde_json::from_str(payload).unwrap_or_else(|e| {
        eprintln!("invalid {label} request: {e}");
        process::exit(2);
    })
}

fn main() {
    let cmd = std::env::args().nth(1).unwrap_or_else(|| "locate".to_string());
    let mut payload = String::new();
    let _ = io::stdin().read_to_string(&mut payload);

    match cmd.as_str() {
        "index" => {
            let req: IndexReq = parse_req(&payload, "index");
            match index_repository(Path::new(&req.repo_root), &database(&req.address, Some(Path::new(&req.repo_root))), req.max_files) {
                Ok(stats) => println!("{}", serde_json::to_string(&stats).unwrap()),
                Err(err) => {
                    eprintln!("{err}");
                    process::exit(1);
                }
            }
        }
        "locate" => {
            let req: LocateReq = parse_req(&payload, "locate");
            match locate_in_index(&database(&req.address, None), &req.query, req.limit, req.mode) {
                Ok(res) => println!("{}", serde_json::to_string(&res).unwrap()),
                Err(err) => {
                    eprintln!("{err}");
                    process::exit(1);
                }
            }
        }
        "bench" => {
            let req: LocateReq = parse_req(&payload, "bench");
            let conn = open_index_db(&database(&req.address, None)).unwrap_or_else(|e| {
                eprintln!("{e}");
                process::exit(1);
            });
            let iters = req.warm_iterations.max(1);
            let mut times = Vec::with_capacity(iters);
            let mut last = None;
            for _ in 0..iters {
                let res = locate_with_conn(&conn, &req.query, req.limit, req.mode).unwrap_or_else(|e| {
                    eprintln!("{e}");
                    process::exit(1);
                });
                times.push(res.elapsed_ms);
                last = Some(res);
            }
            times.sort_by(f64::total_cmp);
            let p50 = times[times.len() / 2];
            let p95 = times[((times.len() - 1) as f64 * 0.95).round() as usize];
            println!(
                "{}",
                serde_json::json!({
                    "iterations": iters,
                    "warm_p50_ms": p50,
                    "warm_p95_ms": p95,
                    "warm_max_ms": *times.last().unwrap_or(&0.0),
                    "result": last,
                })
            );
        }
        other => {
            eprintln!("unknown command: {other}");
            process::exit(2);
        }
    }
}
