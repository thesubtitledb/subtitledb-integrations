// kernels.c against the same products worked out one element at a time, over the shapes
// that take its different paths. build.sh runs this under node before it links.
#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ggml.h"
#include "ggml-cpu-impl.h"

bool subbot_mul_mat(const struct ggml_compute_params *params, struct ggml_tensor *dst);

// All that kernels.c asks of ggml.
size_t ggml_type_size(enum ggml_type t) { return t == GGML_TYPE_F32 ? 4 : t == GGML_TYPE_F16 ? 2 : 34; }

static uint32_t g_seed = 1;
static float rnd(void) {
  g_seed = g_seed * 1664525u + 1013904223u;
  return (float)(g_seed >> 8) / 8388608.0f - 1.0f;
}

// Exact for the values drawn here, subnormal halves included.
static double half(uint16_t h) {
  const int e = h >> 10 & 31, m = h & 1023;
  const double v = e ? ldexp(1024 + m, e - 25) : ldexp(m, -24);
  return h & 0x8000 ? -v : v;
}

// `pad` bytes after every row, so a kernel that assumes rows touch is caught.
static struct ggml_tensor tensor(enum ggml_type type, int64_t n, int64_t rows, size_t pad) {
  struct ggml_tensor t;
  memset(&t, 0, sizeof t);
  const size_t row = type == GGML_TYPE_Q8_0 ? n / 32 * 34 : n * ggml_type_size(type);
  t.type = type;
  t.ne[0] = n, t.ne[1] = rows, t.ne[2] = t.ne[3] = 1;
  t.nb[0] = ggml_type_size(type), t.nb[1] = row + pad, t.nb[2] = t.nb[3] = t.nb[1] * rows;
  t.data = calloc(t.nb[2] + 64, 1);
  for (int64_t r = 0; r < rows; r++) {
    char *p = (char *)t.data + r * t.nb[1];
    for (int64_t i = 0; i < n; i++) {
      if (type == GGML_TYPE_F32) ((float *)p)[i] = rnd() * 3;
      else if (type == GGML_TYPE_F16) ((uint16_t *)p)[i] = (uint16_t)((rnd() < 0 ? 0x8000 : 0) | (i % 7 ? 0x3000 + (int)(fabsf(rnd()) * 0x0fff) : (int)(fabsf(rnd()) * 0x3ff)));
      else {
        if (i % 32 == 0) *(uint16_t *)(p + i / 32 * 34) = (uint16_t)(0x1c00 + (int)(fabsf(rnd()) * 0x0bff));
        *(int8_t *)(p + i / 32 * 34 + 2 + i % 32) = (int8_t)(rnd() * 127);
      }
    }
  }
  return t;
}

static double at(const struct ggml_tensor *t, int64_t r, int64_t i) {
  const char *p = (const char *)t->data + r * t->nb[1];
  if (t->type == GGML_TYPE_F32) return ((const float *)p)[i];
  if (t->type == GGML_TYPE_F16) return half(((const uint16_t *)p)[i]);
  return *(const int8_t *)(p + i / 32 * 34 + 2 + i % 32) * half(*(const uint16_t *)(p + i / 32 * 34));
}

static int g_bad = 0, g_ran = 0;

static void check(enum ggml_type ta, enum ggml_type tb, int64_t n, int64_t rows, int64_t cols, size_t pad, int threads) {
  struct ggml_tensor a = tensor(ta, n, rows, ta == GGML_TYPE_Q8_0 ? pad / 2 * 2 : pad), b = tensor(tb, n, cols, pad);
  // A block of zeros has no scale to divide by.
  if (tb == GGML_TYPE_F32 && n >= 64) memset(b.data, 0, 32 * sizeof(float));
  struct ggml_tensor d = tensor(GGML_TYPE_F32, rows, cols, pad);
  struct ggml_tensor ref = tensor(GGML_TYPE_F32, rows, cols, pad);
  memcpy(ref.data, d.data, d.nb[2]);
  d.src[0] = &a, d.src[1] = &b;
  bool took = true;
  for (int i = 0; i < threads; i++) {
    struct ggml_compute_params p;
    memset(&p, 0, sizeof p);
    p.ith = i, p.nth = threads;
    took = subbot_mul_mat(&p, &d) && took;
  }
  double worst = took ? 0 : INFINITY;
  for (int64_t c = 0; c < cols && took; c++) {
    double scale[256];
    for (int64_t k = 0; k < n / 32 && ta == GGML_TYPE_Q8_0; k++) {
      double m = 0;
      for (int i = 0; i < 32; i++) m = fmax(m, fabs(at(&b, c, k * 32 + i)));
      scale[k] = m / 127;
    }
    for (int64_t r = 0; r < rows; r++) {
      double sum = 0, size = 0;
      for (int64_t i = 0; i < n; i++) {
        double y = at(&b, c, i);
        // The activations are 8 bits too: the step is a 127th of the block's largest.
        if (ta == GGML_TYPE_Q8_0) y = scale[i / 32] > 0 ? nearbyint(y / scale[i / 32]) * scale[i / 32] : 0;
        const double v = at(&a, r, i) * y;
        sum += v, size += fabs(v);
      }
      const double got = ((float *)((char *)d.data + c * d.nb[1]))[r];
      worst = fmax(worst, fabs(got - sum) / (size + 1e-9));
    }
  }
  // Nothing written between the rows.
  for (int64_t c = 0; c < cols && pad; c++)
    if (memcmp((char *)d.data + c * d.nb[1] + rows * 4, (char *)ref.data + c * d.nb[1] + rows * 4, pad)) worst = INFINITY;
  g_ran++;
  // One rounding to nearest may go either way at a tie; everything else is float noise.
  if (!(worst < (ta == GGML_TYPE_Q8_0 ? 2e-4 : 2e-6))) {
    g_bad++;
    printf("wrong: %s x %s, %d long, %d rows, %d columns, %d threads, off by %g\n", ta == GGML_TYPE_Q8_0 ? "q8" : ta == GGML_TYPE_F16 ? "f16" : "f32",
           tb == GGML_TYPE_F16 ? "f16" : "f32", (int)n, (int)rows, (int)cols, threads, worst);
  }
  free(a.data), free(b.data), free(d.data), free(ref.data);
}

int main(void) {
  static const int64_t rows[] = {1, 2, 3, 4, 5, 7, 8, 9, 15, 16, 31, 32, 33, 64, 70}, cols[] = {1, 2, 3, 4, 5, 7, 8, 9, 11, 12, 13, 16, 20, 25};
  static const int64_t lens[] = {1, 3, 4, 5, 8, 12, 13, 31, 32, 33, 64, 65};
  static const enum ggml_type floats[] = {GGML_TYPE_F32, GGML_TYPE_F16};
  for (size_t r = 0; r < sizeof rows / sizeof *rows; r++)
    for (size_t c = 0; c < sizeof cols / sizeof *cols; c++) {
      for (int t = 1; t <= 3; t += 2) {
        check(GGML_TYPE_Q8_0, GGML_TYPE_F32, 32, rows[r], cols[c], 0, t);
        check(GGML_TYPE_Q8_0, GGML_TYPE_F32, 384, rows[r], cols[c], 32, t);
      }
      for (size_t n = 0; n < sizeof lens / sizeof *lens; n++)
        for (int k = 0; k < 4; k++) check(floats[k & 1], floats[k >> 1], lens[n], rows[r], cols[c], n % 2 ? 16 : 0, 1 + 2 * (n % 3 == 0));
    }
  printf("kernels: %d products, %d wrong\n", g_ran, g_bad);
  return g_bad ? 1 : 0;
}
