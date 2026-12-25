// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
#ifndef C_ORVLET_FIM_RETRIEVER_H
#define C_ORVLET_FIM_RETRIEVER_H

#include <stdbool.h>

#ifdef __cplusplus
extern "C" {
#endif

/// Execute pure-CPU Tier 1 inline FIM retrieval from a UTF-8 JSON request payload.
/// Caller must release the returned UTF-8 JSON string via `orvlet_fim_string_free`.
char *orvlet_fim_retrieve_json(const char *req_json);

typedef struct FimIndex FimIndex;
FimIndex *orvlet_fim_index_new(const char *target, const char *visible_prefix);
bool orvlet_fim_index_update(const FimIndex *index, const char *changes_json);
char *orvlet_fim_index_query(const FimIndex *index, const char *query_json);
void orvlet_fim_index_free(FimIndex *index);

/// Release a string returned by `orvlet_fim_retrieve_json`.
void orvlet_fim_string_free(char *ptr);

#ifdef __cplusplus
}
#endif

#endif
