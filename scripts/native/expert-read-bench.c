/* Cold random-read bandwidth at an MoE engine's own read pattern: N threads reading expert-sized blocks
 * with the page cache bypassed (macOS F_NOCACHE). Prints one JSON object. Refuses to run when the cache
 * bypass cannot be set, so a page-cache speed is never reported as a disk speed.
 *
 * Ported from an earlier engine project's `iobench.c` (MIT, Copyright (c) 2026 Philip John Basile, itself from
 * JustVugg/colibri, Apache-2.0, Copyright 2026 Vincenzo Fornaro). Modified by Orvlet contributors, 2026: pthreads instead of OpenMP, JSON output,
 * mandatory cache bypass, fixed-seed offsets, macOS only.
 *
 * usage: expert-read-bench <file> <block_bytes> <reads> <threads> */
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

static int fd;
static long blk;
static int reads;
static off_t *offs;
static volatile int next_read = 0;
static int64_t total = 0;
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;

static double now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec + t.tv_nsec * 1e-9; }

static void *worker(void *arg) {
  (void)arg;
  void *buf;
  if (posix_memalign(&buf, 4096, (size_t)blk)) { perror("memalign"); exit(1); }
  int64_t mine = 0;
  for (;;) {
    pthread_mutex_lock(&lock);
    int i = next_read < reads ? next_read++ : -1;
    pthread_mutex_unlock(&lock);
    if (i < 0) break;
    ssize_t r = pread(fd, buf, (size_t)blk, offs[i]);
    if (r < 0) { perror("pread"); exit(1); }
    mine += r;
  }
  pthread_mutex_lock(&lock);
  total += mine;
  pthread_mutex_unlock(&lock);
  free(buf);
  return NULL;
}

int main(int argc, char **argv) {
  if (argc < 5) { fprintf(stderr, "usage: %s file block_bytes reads threads\n", argv[0]); return 2; }
  blk = atol(argv[2]);
  reads = atoi(argv[3]);
  int threads = atoi(argv[4]);
  if (blk < 4096 || reads < 1 || threads < 1 || threads > 64) { fprintf(stderr, "invalid arguments\n"); return 2; }
  fd = open(argv[1], O_RDONLY);
  if (fd < 0) { perror("open"); return 1; }
#ifdef __APPLE__
  if (fcntl(fd, F_NOCACHE, 1) == -1) { fprintf(stderr, "cannot bypass the page cache (%s); refusing to report\n", strerror(errno)); return 3; }
#else
  fprintf(stderr, "this tool needs macOS F_NOCACHE; refusing to report a cached speed\n");
  return 3;
#endif
  off_t size = lseek(fd, 0, SEEK_END);
  if (size < blk * 2) { fprintf(stderr, "file is smaller than two blocks\n"); return 2; }
  offs = malloc((size_t)reads * sizeof(off_t));
  srand(1234);
  for (int i = 0; i < reads; i++) {
    off_t r30 = ((off_t)rand() << 15) | rand();
    offs[i] = ((r30 * 4096) % (size - blk)) & ~4095L;
  }
  pthread_t th[64];
  double t0 = now();
  for (int i = 0; i < threads; i++) pthread_create(&th[i], NULL, worker, NULL);
  for (int i = 0; i < threads; i++) pthread_join(th[i], NULL);
  double dt = now() - t0;
  printf("{\"file\":\"%s\",\"cold\":true,\"blockBytes\":%ld,\"reads\":%d,\"threads\":%d,\"bytes\":%lld,\"seconds\":%.4f,\"gbPerSecond\":%.3f,\"msPerBlock\":%.2f}\n",
         argv[1], blk, reads, threads, (long long)total, dt, total / 1e9 / dt, dt / reads * 1000);
  close(fd);
  free(offs);
  return 0;
}
