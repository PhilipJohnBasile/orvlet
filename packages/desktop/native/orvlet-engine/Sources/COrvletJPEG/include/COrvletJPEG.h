// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
#ifndef ORVLET_JPEG_H
#define ORVLET_JPEG_H
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
typedef enum {
  ORVLET_JPEG_OK = 0, ORVLET_JPEG_INVALID = 1, ORVLET_JPEG_UNSUPPORTED = 2,
  ORVLET_JPEG_RESOURCE = 3, ORVLET_JPEG_CANCELLED = 4
} OrvletJPEGStatus;
typedef int (*OrvletJPEGCancel)(void *context);
typedef struct {
  uint8_t *pixels;
  size_t bytes;
  uint32_t width, height;
  char message[160];
} OrvletJPEGResult;
// All state and allocation belong to this call. Release pixels on success using the companion API.
OrvletJPEGStatus orvlet_jpeg_decode(const uint8_t *data, size_t length,
  uint32_t expected_width, uint32_t expected_height, size_t memory_limit_bytes,
  OrvletJPEGCancel cancelled, void *cancel_context, OrvletJPEGResult *result);
void orvlet_jpeg_release(OrvletJPEGResult *result);
const char *orvlet_jpeg_decoder_version(void);
#ifdef __cplusplus
}
#endif
#endif
