// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * The generated game's WebAssembly physics kernel (specs/game-engine-mode.md, row 2849, web target).
 * It is written into the user's project as `src/kernel.c` and compiled at build time with a wasm32-capable clang and
 * `wasm-ld` (freestanding, no libc, no download) to `dist/kernel.wasm`. The core calls it for body movement when it is
 * loaded; the arithmetic is the TypeScript `moveBody` step for step in IEEE doubles (no fused multiply-add), so every
 * replay digest is identical with or without the kernel. The recorded replays are the parity proof.
 */
export const GAME_KERNEL_C_TEMPLATE = String.raw`// Orvlet game engine physics kernel (WebAssembly). Mirrors moveBody() in src/core.ts exactly.
typedef unsigned char u8;
#define EXPORT __attribute__((visibility("default")))

/* Body block, 16 doubles: 0 x, 1 y, 2 vx, 3 vy, 4 onGround, 5 left, 6 right, 7 jump,
   8 gravity, 9 runSpeed, 10 jumpSpeed, 11 worldWidth, 12 worldHeight, 13 tile, 14 levelWidth, 15 levelHeight. */
static double B[16];
static u8 T[65536];

EXPORT double *kernel_body(void) { return B; }
EXPORT u8 *kernel_tiles(void) { return T; }

static int solid_at(int column, int row) {
  int lw = (int)B[14], lh = (int)B[15];
  if (column < 0 || row < 0 || column >= lw || row >= lh) return 0;
  u8 kind = T[row * lw + column];
  return kind == 1 || kind == 2;
}

static int box_hits_solid(double x, double y, double w, double h) {
  double tile = B[13];
  int left = (int)__builtin_floor(x / tile);
  int right = (int)__builtin_floor((x + w - 1) / tile);
  int top = (int)__builtin_floor(y / tile);
  int bottom = (int)__builtin_floor((y + h - 1) / tile);
  for (int row = top; row <= bottom; row += 1)
    for (int column = left; column <= right; column += 1)
      if (solid_at(column, row)) return 1;
  return 0;
}

EXPORT void kernel_move_body(double width, double height) {
  double tile = B[13];
  double hz = 60.0;
  double direction = (B[6] != 0.0 ? 1.0 : 0.0) - (B[5] != 0.0 ? 1.0 : 0.0);
  B[2] = direction * B[9];
  double nextX = B[0] + B[2] / hz;
  if (nextX < 0) nextX = 0;
  if (nextX > B[11] - width) nextX = B[11] - width;
  if (box_hits_solid(nextX, B[1], width, height)) {
    if (B[2] > 0) nextX = __builtin_floor((nextX + width - 1) / tile) * tile - width;
    if (B[2] < 0) nextX = __builtin_floor(nextX / tile) * tile + tile;
    B[2] = 0;
  }
  B[0] = nextX;
  if (B[7] != 0.0 && B[4] != 0.0) {
    B[3] = -B[10];
    B[4] = 0.0;
  }
  B[3] += B[8] / hz;
  double nextY = B[1] + B[3] / hz;
  if (box_hits_solid(B[0], nextY, width, height)) {
    if (B[3] > 0) {
      nextY = __builtin_floor((nextY + height - 1) / tile) * tile - height;
      B[4] = 1.0;
    } else {
      nextY = __builtin_floor(nextY / tile) * tile + tile;
    }
    B[3] = 0;
  } else if (B[3] > 0 && !box_hits_solid(B[0], nextY + 1, width, height)) {
    B[4] = 0.0;
  }
  B[1] = nextY;
}
`;
