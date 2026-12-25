// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Prints one JSON object with the current and lifetime-peak physical footprint and the disk bytes
// read of each given process (kernel rusage counters; no privileges). Used by bench/perf-matrix.mjs
// to record a server's peak memory without sampling gaps.
//
//   clang -O2 -o procpeak procpeak.c && ./procpeak <pid> [pid...]
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>

int main(int argc, char **argv) {
  if (argc < 2) { fprintf(stderr, "usage: procpeak <pid> [pid...]\n"); return 2; }
  printf("{");
  for (int index = 1; index < argc; index++) {
    int pid = atoi(argv[index]);
    struct rusage_info_v4 usage;
    int alive = proc_pid_rusage(pid, RUSAGE_INFO_V4, (rusage_info_t *)&usage) == 0;
    printf("%s\"%d\":{\"alive\":%d,\"footprint\":%llu,\"peakFootprint\":%llu,\"diskRead\":%llu}", index > 1 ? "," : "", pid, alive,
           alive ? usage.ri_phys_footprint : 0, alive ? usage.ri_lifetime_max_phys_footprint : 0,
           alive ? usage.ri_diskio_bytesread : 0);
  }
  printf("}\n");
  return 0;
}
