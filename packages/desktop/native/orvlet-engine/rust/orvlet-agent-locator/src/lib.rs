// SPDX-License-Identifier: Apache-2.0
// Tier 2 Out-of-Tree SQLite WAL + FTS5 BM25 + Tree-sitter Agent Code-Localization Crate.

pub mod index;
pub mod query;

pub use index::{IndexStats, assert_out_of_tree, index_repo_files, index_repository, open_index_db};
pub use query::{
    LocateHit, LocateMode, LocateResult, extract_query_terms, locate_in_index, locate_with_conn,
};
