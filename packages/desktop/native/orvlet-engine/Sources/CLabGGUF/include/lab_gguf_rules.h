// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Per-token hooks of the GGUF generation loop (specs/orvlet-engine-sampling-controls.md and
// specs/orvlet-engine-power-and-diagnostics.md): logit bias, banned strings with rollback, the
// first-token constraint of token healing, and the power policy's duty cycle.

#pragma once
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
// The power policy's current decode duty cycle (0 < d <= 1), read before every sampled token. Set once
// by the Swift owner; without it the loop never waits.
typedef double (*lab_gguf_duty_source)(void);
void lab_gguf_set_duty_source(lab_gguf_duty_source);

// The power policy's decode slot limit (row 1217): the most requests a batched context admits to
// decode together; 0 or less means no limit. Read before every admission of a waiting request; running
// and paged-out requests are never evicted for it. Set once by the Swift owner.
typedef int32_t (*lab_gguf_slot_limit_source)(void);
void lab_gguf_set_slot_limit_source(lab_gguf_slot_limit_source);
// The limit now (0: none), for the batching loop and tests.
int32_t lab_gguf_slot_limit(void);

// Process-wide totals for throttled GGUF steps (duty cycle below 1), for diagnostics and tests:
// measured synchronized work, the waits the policy asked for, and the time actually slept.
typedef struct {
  unsigned long long steps;
  double work_seconds;
  double requested_wait_seconds;
  double slept_seconds;
} lab_gguf_duty_counters;
void lab_gguf_duty_stats(lab_gguf_duty_counters *out);
// lab_gguf_generate_chat returns this when a banned string appeared: result_json then holds
// {"rollback":{"keep":[bytes of the answer to keep],"keep_tokens":n,"ends":[absolute token ends],"ban":[bytes of the token piece to ban]}}.
#define LAB_GGUF_ROLLBACK 4
#ifdef __cplusplus
}
#endif
