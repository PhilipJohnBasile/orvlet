// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The emulator debugger harness (specs/game-engine-mode.md, "Emulator debugger tools", row 2880) as source text. The
// Local Host and the bundled game tools server compile it on first use with the Mac's own clang against the user's
// libmgba (MPL-2.0, linked dynamically, never bundled). Keeping the C source here makes it travel with both bundles.
export const MGBA_DEBUG_HARNESS_SOURCE = String.raw`// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Emulator debugger session over libmgba (MPL-2.0, linked dynamically, not bundled) for the game-engine agent tools
// (specs/game-engine-mode.md, "Emulator debugger tools", row 2880). One process holds one Game Boy or GBA machine and
// answers line commands on stdin with one JSON line each on stdout:
//   break ADDR | unbreak ADDR | watch ADDR LEN | unwatch ADDR | keys MASK | reset
//   cont MAXFRAMES            run until a breakpoint or watchpoint stops it, or MAXFRAMES video frames pass
//   step N                    execute N instructions
//   frames N                  run N whole frames at full speed (breakpoints are not checked)
//   regs | state              registers; machine state
//   read ADDR LEN | write ADDR HEX
//   cycles N [START END]      per frame: CPU cycles spent executing (not halted), and inside START..END when given
//   shot PATH                 write the current picture as a binary PPM
//   quit
// Addresses are bus addresses (VRAM, OAM, palette RAM, I/O and work RAM are all on the bus). Reads are side-effect free.
#include <mgba/core/core.h>
#include <mgba/core/timing.h>
#include <mgba/internal/arm/arm.h>
#include <mgba/internal/sm83/sm83.h>
#include <mgba-util/vfs.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_BREAKS 32
#define MAX_WATCHES 8
#define MAX_WATCH_LEN 16
#define MAX_READ 0x18000
#define MAX_PROFILE_FRAMES 600

static struct mCore *core;
static int isArm;
static uint32_t breaks[MAX_BREAKS];
static int breakCount;
static struct { uint32_t address; int length; uint8_t last[MAX_WATCH_LEN]; } watches[MAX_WATCHES];
static int watchCount;
static uint32_t *pixels;
static unsigned width, height;

/** The address of the instruction about to execute. ARM keeps PC one instruction ahead of it. */
static uint32_t currentPc(void) {
  if (isArm) {
    struct ARMCore *cpu = core->cpu;
    return (uint32_t)cpu->gprs[ARM_PC] - (cpu->executionMode == MODE_THUMB ? 2u : 4u);
  }
  return ((struct SM83Core *)core->cpu)->pc;
}

static int halted(void) {
  return isArm ? ((struct ARMCore *)core->cpu)->halted != 0 : ((struct SM83Core *)core->cpu)->halted;
}

/** Elapsed CPU clock cycles. libmgba counts a Game Boy at normal speed in half cycles, so a frame is 70224 here as on hardware. */
static int64_t now(void) {
  int64_t ticks = mTimingCurrentTime(core->timing);
  if (isArm) return ticks;
  int multiplier = ((struct SM83Core *)core->cpu)->tMultiplier;
  return multiplier > 1 ? ticks / multiplier : ticks;
}

static uint8_t peek(uint32_t address) { return (uint8_t)core->rawRead8(core, address, -1); }

static void refreshWatches(void) {
  for (int w = 0; w < watchCount; w++)
    for (int i = 0; i < watches[w].length; i++) watches[w].last[i] = peek(watches[w].address + (uint32_t)i);
}

/** Returns the index of a watchpoint whose bytes changed, or -1. */
static int changedWatch(uint32_t *where, int *before, int *after) {
  for (int w = 0; w < watchCount; w++)
    for (int i = 0; i < watches[w].length; i++) {
      uint8_t value = peek(watches[w].address + (uint32_t)i);
      if (value != watches[w].last[i]) {
        *where = watches[w].address + (uint32_t)i; *before = watches[w].last[i]; *after = value;
        watches[w].last[i] = value;
        return w;
      }
    }
  return -1;
}

static int isBreak(uint32_t pc) {
  for (int i = 0; i < breakCount; i++) if (breaks[i] == pc) return 1;
  return 0;
}

static void printRegisters(void) {
  if (isArm) {
    struct ARMCore *cpu = core->cpu;
    printf("\"registers\":{");
    for (int i = 0; i < 15; i++) printf("\"r%d\":%u,", i, (uint32_t)cpu->gprs[i]);
    printf("\"pc\":%u,\"cpsr\":%u,\"thumb\":%s}", currentPc(), (uint32_t)cpu->cpsr.packed, cpu->executionMode == MODE_THUMB ? "true" : "false");
  } else {
    struct SM83Core *cpu = core->cpu;
    printf("\"registers\":{\"a\":%u,\"f\":%u,\"b\":%u,\"c\":%u,\"d\":%u,\"e\":%u,\"h\":%u,\"l\":%u,\"sp\":%u,\"pc\":%u}",
           cpu->a, cpu->f.packed, cpu->b, cpu->c, cpu->d, cpu->e, cpu->h, cpu->l, cpu->sp, cpu->pc);
  }
}

static void printState(void) {
  printf("\"frame\":%u,\"cycles\":%lld,\"halted\":%s,", core->frameCounter(core), (long long)now(), halted() ? "true" : "false");
  printRegisters();
}

static void runUntilStop(long maxFrames, long maxSteps) {
  uint32_t startFrame = core->frameCounter(core);
  int64_t startCycles = now();
  long steps = 0;
  const char *reason = "frames";
  uint32_t watchAddress = 0; int before = 0, after = 0;
  refreshWatches();
  for (;;) {
    core->step(core);
    steps++;
    if (watchCount > 0 && changedWatch(&watchAddress, &before, &after) >= 0) { reason = "watchpoint"; break; }
    if (breakCount > 0 && isBreak(currentPc())) { reason = "breakpoint"; break; }
    if ((long)(core->frameCounter(core) - startFrame) >= maxFrames) break;
    if (steps >= maxSteps) { reason = "steps"; break; }
  }
  printf("{\"ok\":true,\"stopped\":\"%s\",\"steps\":%ld,\"cyclesRun\":%lld,", reason, steps, (long long)(now() - startCycles));
  if (!strcmp(reason, "watchpoint")) printf("\"watch\":{\"address\":%u,\"before\":%d,\"after\":%d},", watchAddress, before, after);
  printState();
  printf("}\n");
}

static void profile(long frames, long start, long end) {
  if (frames < 1) frames = 1;
  if (frames > MAX_PROFILE_FRAMES) frames = MAX_PROFILE_FRAMES;
  printf("{\"ok\":true,\"frameCycles\":%d,\"frames\":[", core->frameCycles(core));
  long long totalActive = 0, maxActive = 0, totalSpan = 0, maxSpan = 0;
  int inside = 0; int64_t entered = 0;
  for (long f = 0; f < frames; f++) {
    uint32_t frame = core->frameCounter(core);
    long long active = 0, total = 0, span = 0; long entries = 0;
    while (core->frameCounter(core) == frame) {
      int wasHalted = halted();
      uint32_t pc = currentPc();
      if (start >= 0 && !inside && pc == (uint32_t)start) { inside = 1; entered = now(); entries++; }
      else if (inside && pc == (uint32_t)end) { inside = 0; span += now() - entered; }
      int64_t before = now();
      core->step(core);
      int64_t spent = now() - before;
      total += spent;
      if (!wasHalted) active += spent;
    }
    // A span still open at the frame boundary is charged to this frame and keeps running into the next one.
    if (inside) { span += now() - entered; entered = now(); }
    totalActive += active; totalSpan += span;
    if (active > maxActive) maxActive = active;
    if (span > maxSpan) maxSpan = span;
    printf("%s{\"frame\":%u,\"total\":%lld,\"active\":%lld", f ? "," : "", frame, total, active);
    if (start >= 0) printf(",\"span\":%lld,\"entries\":%ld,\"open\":%s", span, entries, inside ? "true" : "false");
    printf("}");
  }
  printf("],\"meanActive\":%lld,\"maxActive\":%lld", totalActive / frames, maxActive);
  if (start >= 0) printf(",\"meanSpan\":%lld,\"maxSpan\":%lld", totalSpan / frames, maxSpan);
  printf("}\n");
}

static void fail(const char *message) { printf("{\"ok\":false,\"error\":\"%s\"}\n", message); }

int main(int argc, char **argv) {
  if (argc < 2) return 64;
  core = mCoreFind(argv[1]);
  if (!core) { fprintf(stderr, "no core for ROM\n"); return 2; }
  core->init(core);
  mCoreInitConfig(core, NULL);
  if (!mCoreLoadFile(core, argv[1])) { fprintf(stderr, "load failed\n"); return 3; }
  core->desiredVideoDimensions(core, &width, &height);
  pixels = calloc((size_t)width * height, 4);
  core->setVideoBuffer(core, pixels, width);
  for (int i = 2; i + 1 < argc; i++) if (!strcmp(argv[i], "--sav")) {
    struct VFile *sav = VFileOpen(argv[i + 1], O_CREAT | O_RDWR);
    if (!sav || !core->loadSave(core, sav)) { fprintf(stderr, "save attach failed\n"); return 4; }
  }
  core->reset(core);
  isArm = core->platform(core) == mPLATFORM_GBA;
  char title[32] = {0};
  core->getGameTitle(core, title);
  for (char *p = title; *p; p++) if (*p == '"' || *p == '\\' || (unsigned char)*p < 32) *p = '?';
  printf("{\"ok\":true,\"ready\":true,\"platform\":\"%s\",\"title\":\"%s\",\"width\":%u,\"height\":%u,\"frameCycles\":%d,\"frequency\":%d}\n",
         isArm ? "gba" : "gb", title, width, height, core->frameCycles(core), core->frequency(core));
  fflush(stdout);
  char line[4096];
  while (fgets(line, sizeof line, stdin)) {
    char command[32] = {0}; char rest[4000] = {0};
    sscanf(line, "%31s %3999[^\n]", command, rest);
    if (!strcmp(command, "quit")) break;
    if (!strcmp(command, "break")) {
      uint32_t address = (uint32_t)strtoul(rest, NULL, 0);
      if (!isBreak(address)) { if (breakCount >= MAX_BREAKS) { fail("too many breakpoints"); fflush(stdout); continue; } breaks[breakCount++] = address; }
      printf("{\"ok\":true,\"breakpoints\":%d}\n", breakCount);
    } else if (!strcmp(command, "unbreak")) {
      uint32_t address = (uint32_t)strtoul(rest, NULL, 0);
      for (int i = 0; i < breakCount; i++) if (breaks[i] == address) { breaks[i] = breaks[--breakCount]; break; }
      printf("{\"ok\":true,\"breakpoints\":%d}\n", breakCount);
    } else if (!strcmp(command, "watch")) {
      char *next = NULL; uint32_t address = (uint32_t)strtoul(rest, &next, 0); long length = strtol(next, NULL, 0);
      if (length < 1) length = 1;
      if (length > MAX_WATCH_LEN || watchCount >= MAX_WATCHES) fail("watch range too long or too many watchpoints");
      else { watches[watchCount].address = address; watches[watchCount].length = (int)length; watchCount++; refreshWatches(); printf("{\"ok\":true,\"watchpoints\":%d}\n", watchCount); }
    } else if (!strcmp(command, "unwatch")) {
      uint32_t address = (uint32_t)strtoul(rest, NULL, 0);
      for (int i = 0; i < watchCount; i++) if (watches[i].address == address) { watches[i] = watches[--watchCount]; break; }
      printf("{\"ok\":true,\"watchpoints\":%d}\n", watchCount);
    } else if (!strcmp(command, "keys")) {
      core->setKeys(core, (uint32_t)strtoul(rest, NULL, 0));
      printf("{\"ok\":true,\"keys\":%u}\n", core->getKeys(core));
    } else if (!strcmp(command, "reset")) {
      core->reset(core);
      printf("{\"ok\":true,"); printState(); printf("}\n");
    } else if (!strcmp(command, "cont")) {
      long frames = strtol(rest, NULL, 0);
      runUntilStop(frames < 1 ? 1 : frames, 50000000);
    } else if (!strcmp(command, "step")) {
      long count = strtol(rest, NULL, 0);
      if (count < 1) count = 1;
      if (count > 1000000) count = 1000000;
      int64_t start = now();
      for (long i = 0; i < count; i++) core->step(core);
      printf("{\"ok\":true,\"steps\":%ld,\"cyclesRun\":%lld,", count, (long long)(now() - start)); printState(); printf("}\n");
    } else if (!strcmp(command, "frames")) {
      long count = strtol(rest, NULL, 0);
      if (count < 1) count = 1;
      if (count > 100000) count = 100000;
      for (long i = 0; i < count; i++) core->runFrame(core);
      printf("{\"ok\":true,"); printState(); printf("}\n");
    } else if (!strcmp(command, "regs") || !strcmp(command, "state")) {
      printf("{\"ok\":true,"); printState(); printf("}\n");
    } else if (!strcmp(command, "read")) {
      char *next = NULL; uint32_t address = (uint32_t)strtoul(rest, &next, 0); long length = strtol(next, NULL, 0);
      if (length < 1 || length > MAX_READ) fail("length out of range");
      else {
        printf("{\"ok\":true,\"address\":%u,\"length\":%ld,\"hex\":\"", address, length);
        for (long i = 0; i < length; i++) printf("%02x", peek(address + (uint32_t)i));
        printf("\"}\n");
      }
    } else if (!strcmp(command, "write")) {
      char *next = NULL; uint32_t address = (uint32_t)strtoul(rest, &next, 0);
      while (*next == ' ') next++;
      long written = 0;
      for (; next[0] && next[1] && next[0] != '\n'; next += 2, written++) {
        char byte[3] = { next[0], next[1], 0 };
        core->busWrite8(core, address + (uint32_t)written, (uint8_t)strtoul(byte, NULL, 16));
      }
      printf("{\"ok\":true,\"written\":%ld}\n", written);
    } else if (!strcmp(command, "cycles")) {
      long frames = 1, start = -1, end = -1;
      int fields = sscanf(rest, "%li %li %li", &frames, &start, &end);
      if (fields == 2) fail("give both START and END, or neither");
      else profile(frames, fields >= 3 ? start : -1, end);
    } else if (!strcmp(command, "shot")) {
      FILE *out = fopen(rest, "wb");
      if (!out) fail("cannot write the picture");
      else {
        fprintf(out, "P6\n%u %u\n255\n", width, height);
        unsigned long hash = 5381;
        for (unsigned i = 0; i < width * height; i++) { uint32_t p = pixels[i]; fputc(p & 255, out); fputc((p >> 8) & 255, out); fputc((p >> 16) & 255, out); hash = hash * 33 + p; }
        fclose(out);
        printf("{\"ok\":true,\"width\":%u,\"height\":%u,\"hash\":\"%lx\"}\n", width, height, hash);
      }
    } else fail("unknown command");
    fflush(stdout);
  }
  core->deinit(core);
  free(pixels);
  return 0;
}
`;
