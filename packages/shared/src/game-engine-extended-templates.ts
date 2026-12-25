// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Self-contained original open-source hardware/homebrew templates for CPU-only compilation,
// synthesis, and simulation across rows 2852, 2853, 2856, 2858, 2859, 2864, 2865, 2867, 2871, 2872.

export const FPGA_MINI_CONSOLE_VERILOG = `module orvlet_mini_console (
  input  wire       clk,
  input  wire       rst,
  output reg  [7:0] x,
  output reg  [6:0] y,
  output reg  [7:0] r,
  output reg  [7:0] g,
  output reg  [7:0] b,
  output reg        frame_done,
  output reg        audio_out
);
  reg [7:0] ball_x;
  reg [6:0] ball_y;
  reg       dir_x;
  reg       dir_y;
  reg [7:0] tone_div;

  always @(posedge clk) begin
    if (rst) begin
      x <= 8'd0;
      y <= 7'd0;
      ball_x <= 8'd24;
      ball_y <= 7'd20;
      dir_x <= 1'b0;
      dir_y <= 1'b0;
      tone_div <= 8'd0;
      audio_out <= 1'b0;
      frame_done <= 1'b0;
      r <= 8'd0;
      g <= 8'd0;
      b <= 8'd0;
    end else begin
      frame_done <= 1'b0;
      tone_div <= tone_div + 8'd1;
      if (tone_div == 8'd95) begin
        tone_div <= 8'd0;
        audio_out <= ~audio_out;
      end
      if (x >= ball_x && x < (ball_x + 8'd16) && y >= ball_y && y < (ball_y + 7'd16)) begin
        r <= 8'hF0; g <= 8'hB0; b <= 8'h20;
      end else begin
        r <= x; g <= {y, 1'b0}; b <= 8'h40;
      end
      if (x == 8'd159) begin
        x <= 8'd0;
        if (y == 7'd119) begin
          y <= 7'd0;
          frame_done <= 1'b1;
          ball_x <= dir_x ? (ball_x - 8'd3) : (ball_x + 8'd3);
          ball_y <= dir_y ? (ball_y - 7'd2) : (ball_y + 7'd2);
          if (ball_x >= 8'd136) dir_x <= 1'b1;
          else if (ball_x <= 8'd6) dir_x <= 1'b0;
          if (ball_y >= 7'd96) dir_y <= 1'b1;
          else if (ball_y <= 7'd6) dir_y <= 1'b0;
        end else begin
          y <= y + 7'd1;
        end
      end else begin
        x <= x + 8'd1;
      end
    end
  end
endmodule
`;

export const FPGA_VERILATOR_TB_CPP = `#include <cstdint>
#include <cstdio>
#include <set>
#include <string>
#include <vector>
#include "Vorvlet_mini_console.h"
#include "verilated.h"

int main(int argc, char **argv) {
  Verilated::commandArgs(argc, argv);
  Vorvlet_mini_console top;
  top.clk = 0;
  top.rst = 1;
  for (int i = 0; i < 4; ++i) {
    top.clk = 1; top.eval();
    top.clk = 0; top.eval();
  }
  top.rst = 0;

  constexpr int kFrames = 3;
  std::vector<uint32_t> hashes;
  std::set<uint32_t> colors;
  int audioEdges = 0;
  int lastAudio = 0;

  for (int f = 0; f < kFrames; ++f) {
    uint32_t h = 2166136261u;
    for (int p = 0; p < 160 * 120; ++p) {
      top.clk = 1; top.eval();
      uint32_t rgb = (uint32_t(top.r) << 16) | (uint32_t(top.g) << 8) | uint32_t(top.b);
      colors.insert(rgb);
      h ^= rgb;
      h *= 16777619u;
      if (top.audio_out != lastAudio) {
        ++audioEdges;
        lastAudio = top.audio_out;
      }
      top.clk = 0; top.eval();
    }
    hashes.push_back(h);
  }
  bool differ = hashes.size() >= 2 && hashes[0] != hashes[1];
  std::printf(
    "{\\"topModule\\":\\"orvlet_mini_console\\",\\"width\\":160,\\"height\\":120,\\"frames\\":%d,\\"fps\\":60,\\"variedPixels\\":%s,\\"framesDiffer\\":%s,\\"audioEdges\\":%d,\\"frameHashes\\":[\\"%08x\\",\\"%08x\\",\\"%08x\\"]}\\n",
    kFrames,
    colors.size() > 8 ? "true" : "false",
    differ ? "true" : "false",
    audioEdges,
    hashes[0], hashes[1], hashes[2]
  );
  return 0;
}
`;

export function segaM68kHeaderSource(variant: "genesis" | "pico"): string {
  const consoleName = variant === "pico" ? "SEGA PICO       " : "SEGA MEGA DRIVE ";
  return `
    .section .vectors,"ax"
    .long 0x00FFFE00
    .long _start
    .rept 62
    .long _start
    .endr
    .org 0x100
    .ascii "${consoleName}"
    .ascii "(C)ORVLET 2026  "
    .ascii "ORVLET HOMEBREW ORIGINAL ENGINE                 "
    .ascii "ORVLET HOMEBREW ORIGINAL ENGINE                 "
    .ascii "GM 00000001-00"
    .word 0x0000
    .ascii "J               "
    .long 0x00000000
    .long 0x0000FFFF
    .long 0x00FF0000
    .long 0x00FFFFFF
    .section .text
    .globl _start
_start:
    moveq #0, %d0
.loop:
    addq.l #1, %d0
    bra.s .loop
`;
}

export const SEGA_M68K_LINKER_SCRIPT = `ENTRY(_start)
SECTIONS {
  . = 0x00000000;
  .vectors : { *(.vectors) }
  . = 0x00000200;
  .text : { *(.text*) }
}
`;

export const Z80_HOMEBREW_C = `volatile unsigned char frame_counter = 0;
void main(void) {
  while (1) {
    frame_counter++;
  }
}
`;

export const CC65_RETRO_C = `volatile unsigned char frame = 0;
int main(void) {
  unsigned char i;
  for (i = 0; i < 16; ++i) {
    frame += i;
  }
  return (int)frame;
}
`;

export const FDS_6502_ASM = `.segment "CODE"
start:
  ldx #$00
loop:
  inx
  bne loop
  rts
`;

export const SUPERVISION_65C02_ASM = `.setcpu "65C02"
.segment "CODE"
start:
  stz $00
loop:
  inc $00
  bra loop
`;

export const ARM_HOMEBREW_C = `volatile unsigned int vblank_ticks = 0;
void _start(void) {
  while (1) {
    vblank_ticks += 1u;
  }
}
`;

export const DOS_MODE13H_NASM = `org 0x100
start:
  mov ax, 0x0013
  int 0x10
  mov ax, 0xA000
  mov es, ax
  xor di, di
  mov cx, 320
  mov al, 0x2C
  rep stosb
  mov ax, 0x0003
  int 0x10
  mov ax, 0x4C00
  int 0x21
`;

export const TI84CE_HOMEBREW_C = `/* Original open-source TI-84 Plus CE frame loop template (no copyrighted ROM). */
volatile unsigned int ce_frame = 0;
int main(void) {
  for (unsigned int i = 0; i < 60; ++i) ce_frame += i;
  return (int)ce_frame;
}
`;

export const ATARI_2600_DASM = `  processor 6502
  ORG $F000
Reset:
  sei
  cld
  ldx #$FF
  txs
Loop:
  inx
  jmp Loop
  ORG $FFFC
  .word Reset
  .word Reset
`;

export const ATARI_ST_PRG_ASM = `
    .section .header,"ax"
    .short 0x601A
    .long 0x00000010
    .long 0x00000000
    .long 0x00000000
    .long 0x00000000
    .long 0x00000000
    .long 0x00000000
    .short 0x0000
    .section .text
    .globl _start
_start:
    moveq #0, %d0
.loop:
    addq.l #1, %d0
    bra.s .loop
`;

export const ATARI_ST_PRG_LD = `ENTRY(_start)
SECTIONS {
  . = 0x00000000;
  .header : { *(.header) }
  .text : { *(.text*) }
}
`;

