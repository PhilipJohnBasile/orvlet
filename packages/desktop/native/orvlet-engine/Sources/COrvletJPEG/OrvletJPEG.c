// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Public libjpeg API client. No code from the private Pillow binary is linked.
#include "COrvletJPEG.h"
#include <limits.h>
#include <setjmp.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <jpeglib.h>
#include <jerror.h>

typedef struct {
  struct jpeg_decompress_struct decoder;
  struct jpeg_error_mgr error;
  struct jpeg_source_mgr source;
  struct jpeg_progress_mgr progress;
  jmp_buf unwind;
  uint8_t *output;
  int created;
  OrvletJPEGStatus status;
  OrvletJPEGCancel cancelled;
  void *cancel_context;
  char message[160];
} Decoder;

static void fail(Decoder *state, OrvletJPEGStatus status, const char *message) {
  state->status = status;
  snprintf(state->message, sizeof(state->message), "%s", message);
  longjmp(state->unwind, 1);
}
static void check_cancel(Decoder *state) {
  if (state->cancelled && state->cancelled(state->cancel_context))
    fail(state, ORVLET_JPEG_CANCELLED, "CLIP JPEG decoding was cancelled.");
}
static void jpeg_failure(j_common_ptr info) {
  Decoder *state = (Decoder *)info->client_data;
  state->status = info->err->msg_code == JERR_OUT_OF_MEMORY ? ORVLET_JPEG_RESOURCE : ORVLET_JPEG_INVALID;
  snprintf(state->message, sizeof(state->message), "%s", "The JPEG data could not be decoded safely.");
  longjmp(state->unwind, 1);
}
static void silent_message(j_common_ptr info) { (void)info; }
static void source_noop(j_decompress_ptr info) { (void)info; }
static boolean source_empty(j_decompress_ptr info) {
  fail((Decoder *)info->client_data, ORVLET_JPEG_INVALID, "The JPEG data is truncated.");
  return FALSE;
}
static void source_skip(j_decompress_ptr info, long count) {
  if (count <= 0) return;
  if ((size_t)count > info->src->bytes_in_buffer) {
    source_empty(info);
    return;
  }
  info->src->next_input_byte += (size_t)count;
  info->src->bytes_in_buffer -= (size_t)count;
}
static void progress_check(j_common_ptr info) { check_cancel((Decoder *)info->client_data); }

#define ORVLET_STRINGIFY_INNER(x) #x
#define ORVLET_STRINGIFY(x) ORVLET_STRINGIFY_INNER(x)
const char *orvlet_jpeg_decoder_version(void) { return ORVLET_STRINGIFY(LIBJPEG_TURBO_VERSION); }
void orvlet_jpeg_release(OrvletJPEGResult *result) {
  if (!result) return;
  free(result->pixels);
  memset(result, 0, sizeof(*result));
}
OrvletJPEGStatus orvlet_jpeg_decode(const uint8_t *data, size_t length,
  uint32_t expected_width, uint32_t expected_height, size_t memory_limit_bytes,
  OrvletJPEGCancel cancelled, void *cancel_context, OrvletJPEGResult *result) {
  if (!result) return ORVLET_JPEG_INVALID;
  memset(result, 0, sizeof(*result));
  if (!data || length < 4 || length > (10u << 20) || data[0] != 0xff || data[1] != 0xd8
      || !expected_width || !expected_height || expected_width > 16384 || expected_height > 16384
      || (uint64_t)expected_width * expected_height > 40000000
      || memory_limit_bytes < (1u << 20) || memory_limit_bytes > (1u << 30)) {
    snprintf(result->message, sizeof(result->message), "%s", "CLIP JPEG input exceeds its bounded geometry or byte admission.");
    return ORVLET_JPEG_INVALID;
  }
  // Heap state remains defined across longjmp; no modified non-volatile stack state is reused.
  Decoder *state = calloc(1, sizeof(*state));
  if (!state) return ORVLET_JPEG_RESOURCE;
  state->status = ORVLET_JPEG_INVALID;
  state->cancelled = cancelled; state->cancel_context = cancel_context;
  if (setjmp(state->unwind)) {
    OrvletJPEGStatus status = state->status;
    if (state->created) jpeg_destroy_decompress(&state->decoder);
    free(state->output);
    snprintf(result->message, sizeof(result->message), "%s", state->message);
    free(state);
    return status;
  }
  check_cancel(state);
  state->decoder.err = jpeg_std_error(&state->error);
  state->error.error_exit = jpeg_failure; state->error.output_message = silent_message;
  state->decoder.client_data = state;
  // Mark before creation so an allocator error after manager setup is also destroyed safely.
  state->created = 1;
  jpeg_create_decompress(&state->decoder);
  state->decoder.mem->max_memory_to_use = (long)memory_limit_bytes;
  state->source.init_source = source_noop; state->source.fill_input_buffer = source_empty;
  state->source.skip_input_data = source_skip; state->source.resync_to_restart = jpeg_resync_to_restart;
  state->source.term_source = source_noop; state->source.bytes_in_buffer = length;
  state->source.next_input_byte = data; state->decoder.src = &state->source;
  state->progress.progress_monitor = progress_check; state->decoder.progress = &state->progress;
  if (jpeg_read_header(&state->decoder, TRUE) != JPEG_HEADER_OK)
    fail(state, ORVLET_JPEG_INVALID, "The JPEG image header is incomplete.");
  if (state->decoder.image_width != expected_width || state->decoder.image_height != expected_height)
    fail(state, ORVLET_JPEG_INVALID, "The JPEG dimensions changed after image admission.");
  if (state->decoder.data_precision != 8 || (state->decoder.num_components != 1 && state->decoder.num_components != 3))
    fail(state, ORVLET_JPEG_UNSUPPORTED, "CLIP JPEG decoding supports eight-bit RGB or grayscale images.");
  size_t output_bytes = (size_t)expected_width * expected_height * 3;
  if (output_bytes > memory_limit_bytes / 2)
    fail(state, ORVLET_JPEG_RESOURCE, "The CLIP JPEG decode needs more admitted working memory.");
  // Original full-scale Pillow decoding keeps these public defaults (draft mode is absent).
  state->decoder.scale_num = 1; state->decoder.scale_denom = 1;
  state->decoder.out_color_space = JCS_RGB;
  state->decoder.dct_method = JDCT_ISLOW;
  state->decoder.do_fancy_upsampling = TRUE; state->decoder.do_block_smoothing = TRUE;
  state->decoder.mem->max_memory_to_use = (long)(memory_limit_bytes - output_bytes);
  check_cancel(state);
  if (!jpeg_start_decompress(&state->decoder))
    fail(state, ORVLET_JPEG_INVALID, "The JPEG image body is incomplete.");
  if (state->decoder.output_width != expected_width || state->decoder.output_height != expected_height
      || state->decoder.output_components != 3)
    fail(state, ORVLET_JPEG_INVALID, "The JPEG decoded geometry differs from its admitted RGB image.");
  state->output = malloc(output_bytes);
  if (!state->output) fail(state, ORVLET_JPEG_RESOURCE, "CLIP JPEG pixel allocation failed.");
  while (state->decoder.output_scanline < state->decoder.output_height) {
    check_cancel(state);
    JSAMPROW row = state->output + (size_t)state->decoder.output_scanline * expected_width * 3;
    if (jpeg_read_scanlines(&state->decoder, &row, 1) != 1)
      fail(state, ORVLET_JPEG_INVALID, "The JPEG pixel rows are incomplete.");
  }
  check_cancel(state);
  if (!jpeg_finish_decompress(&state->decoder))
    fail(state, ORVLET_JPEG_INVALID, "The JPEG image did not finish decoding.");
  jpeg_destroy_decompress(&state->decoder); state->created = 0;
  result->pixels = state->output; result->bytes = output_bytes;
  result->width = expected_width; result->height = expected_height;
  state->output = NULL; free(state);
  return ORVLET_JPEG_OK;
}
