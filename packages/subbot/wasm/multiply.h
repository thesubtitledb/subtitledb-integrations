// The integer kernels: how kernels.c and parakeet.c multiply, on one WASM SIMD thread.
//
// Everything is multiplied as integers, in blocks of 32 values with a scale each, which is
// ggml's q8_0. The weights are laid out once, as a model is read: four rows side by side, so
// that no product ends in a sum across a vector.
//
// There are three builds, and engine.ts asks the browser which one is right. Plain SIMD
// multiplies 16-bit values in pairs. BYTES multiplies bytes and adds two products in 16
// bits, which is faster on ARM alone. Relaxed SIMD has the byte dot product, one instruction
// on newer processors, which leaves open what a second factor over 127 means: ARM takes it
// as signed and x86 as unsigned, where the weights are moved up by 128. Older x86 processors
// cannot hold such sums and get the plain build.
#pragma once
#include <math.h>
#include <stdbool.h>
#include <stdlib.h>
#include <string.h>

#include "simd.h"

#define BLOCK 32 // values that share a scale
#define ROWS 4   // weight rows side by side
#define PAIR 8   // weight rows a kernel takes
#define TILE 32  // weight rows kept in the cache while the columns go past

// How each build multiplies: STEP values of a row together, SPAN of a block at a time.
#if defined(__wasm_relaxed_simd__) || defined(BYTES)
#define STEP 4
typedef int8_t act;
#define FINE 127.0f // steps an activation has either way
#else
#define STEP 2
typedef int16_t act;
#define FINE 16383.0f
#endif

#ifdef BYTES
#define SPAN 8 // two steps, added in 16 bits before they widen, in halves of a vector
typedef struct {
  v128_t a, b;
} wide;
static inline wide WEIGHTS(const int8_t *p) { return (wide){wasm_v128_load(p), wasm_v128_load(p + 16)}; }
static inline wide SPLAT(const act *p) { return (wide){wasm_v128_load32_splat(p), wasm_v128_load32_splat(p + 16)}; }
static inline wide DOT(wide s, wide x, wide w) {
  const v128_t a = wasm_i16x8_add(wasm_i16x8_extmul_low_i8x16(x.a, w.a), wasm_i16x8_extmul_low_i8x16(x.b, w.b));
  const v128_t b = wasm_i16x8_add(wasm_i16x8_extmul_high_i8x16(x.a, w.a), wasm_i16x8_extmul_high_i8x16(x.b, w.b));
  return (wide){wasm_i32x4_add(s.a, wasm_i32x4_extadd_pairwise_i16x8(a)), wasm_i32x4_add(s.b, wasm_i32x4_extadd_pairwise_i16x8(b))};
}
static inline wide START(const int32_t *p) { return (wide){wasm_v128_load32_splat(p), wasm_i32x4_const_splat(0)}; }
static inline v128_t TOTAL(wide s) {
  return wasm_i32x4_add(wasm_i32x4_shuffle(s.a, s.b, 0, 2, 4, 6), wasm_i32x4_shuffle(s.a, s.b, 1, 3, 5, 7));
}
#else
#define SPAN STEP
typedef v128_t wide;
#define SPLAT(p) wasm_v128_load32_splat(p)
#define START(p) wasm_v128_load32_splat(p)
#define TOTAL(s) (s)
#if STEP == 2
#define WEIGHTS(p) wasm_i16x8_load8x8(p)
#define DOT(s, x, w) wasm_i32x4_add(s, wasm_i32x4_dot_i16x8(x, w))
#else
#define WEIGHTS(p) wasm_v128_load(p)
#ifndef EMULATE
#define DOT(s, x, w) wasm_i32x4_relaxed_dot_i8x16_i7x16_add(x, w, s)
#else // for the tests: 0x80 what x86 does, 0 what ARM does
#define WIDE(half, w) (EMULATE ? wasm_u16x8_extend_##half##_u8x16(w) : wasm_i16x8_extend_##half##_i8x16(w))
static inline v128_t DOT(v128_t s, v128_t x, v128_t w) {
  const v128_t a = wasm_i32x4_dot_i16x8(wasm_i16x8_extend_low_i8x16(x), WIDE(low, w));
  const v128_t b = wasm_i32x4_dot_i16x8(wasm_i16x8_extend_high_i8x16(x), WIDE(high, w));
  return wasm_i32x4_add(s, wasm_i32x4_add(wasm_i32x4_shuffle(a, b, 0, 2, 4, 6), wasm_i32x4_shuffle(a, b, 1, 3, 5, 7)));
}
#endif
#endif
#endif

// The sign bit of a stored weight: turned over where it is read as unsigned.
static uint8_t g_flip;
__attribute__((constructor)) static void find_flip(void) {
#ifdef __wasm_relaxed_simd__
  const v128_t s = DOT(wasm_i32x4_const_splat(0), wasm_i8x16_splat(1), wasm_i8x16_splat(-1));
  g_flip = wasm_i32x4_extract_lane(s, 0) > 0 ? 0x80 : 0;
#endif
}

typedef struct {
  uint16_t d;
  int8_t q[BLOCK];
} q8_block;

// A block of four rows: their scales, then STEP values of each row in turn.
typedef struct {
  uint16_t d[ROWS];
  int8_t w[ROWS * BLOCK];
} weights;
_Static_assert(sizeof(weights) == ROWS * sizeof(q8_block), "rows are packed in place");

// A block of four columns, or four blocks of one: scales, what sums start from, which
// makes up for turned signs, and STEP values of each in turn.
typedef struct {
  float d[4];
  int32_t start[4];
  act x[4 * BLOCK];
} acts;

// Kept between calls and grown when a window needs more.
static _Thread_local void *g_buf[4];
static _Thread_local size_t g_cap[4];
static void *scratch(int i, size_t n) {
  if (n > g_cap[i]) {
    free(g_buf[i]);
    g_buf[i] = aligned_alloc(16, (n + 15) & ~(size_t)15);
    g_cap[i] = g_buf[i] ? n : 0;
  }
  return g_buf[i];
}

static inline void turn(v128_t v[4]) {
  const v128_t a = wasm_i32x4_shuffle(v[0], v[1], 0, 4, 1, 5), b = wasm_i32x4_shuffle(v[0], v[1], 2, 6, 3, 7);
  const v128_t c = wasm_i32x4_shuffle(v[2], v[3], 0, 4, 1, 5), d = wasm_i32x4_shuffle(v[2], v[3], 2, 6, 3, 7);
  v[0] = wasm_i64x2_shuffle(a, c, 0, 2);
  v[1] = wasm_i64x2_shuffle(a, c, 1, 3);
  v[2] = wasm_i64x2_shuffle(b, d, 0, 2);
  v[3] = wasm_i64x2_shuffle(b, d, 1, 3);
}

// ---- to integers ----

static const float g_none[BLOCK];

// Value j of four runs of floats, for every j.
static inline void across(const float *const run[4], v128_t v[BLOCK]) {
  for (int j = 0; j < BLOCK; j += 4) {
    for (int k = 0; k < 4; k++) v[j + k] = wasm_v128_load(run[k] + j);
    turn(v + j);
  }
}

// Each lane of the block to integers up to `top` either way, left in the low bits. The
// step it took, for each lane.
static inline v128_t to_ints(v128_t v[BLOCK], float top) {
  v128_t m = wasm_f32x4_abs(v[0]);
  for (int j = 1; j < BLOCK; j++) m = wasm_f32x4_pmax(m, wasm_f32x4_abs(v[j]));
  const v128_t some = wasm_f32x4_gt(m, wasm_f32x4_const_splat(0));
  const v128_t inv = wasm_v128_and(some, wasm_f32x4_div(wasm_f32x4_splat(top), m));
  for (int j = 0; j < BLOCK; j++) v[j] = FMA(v[j], inv, wasm_f32x4_const_splat(12582912.0f));
  return wasm_f32x4_mul(m, wasm_f32x4_splat(1 / top));
}

// The low bytes of four vectors, those of a lane together.
static inline v128_t bytes(const v128_t v[4]) {
  const v128_t low = wasm_i32x4_const_splat(255);
  const v128_t ab = wasm_v128_or(wasm_v128_and(v[0], low), wasm_i32x4_shl(wasm_v128_and(v[1], low), 8));
  return wasm_v128_or(ab, wasm_v128_or(wasm_i32x4_shl(wasm_v128_and(v[2], low), 16), wasm_i32x4_shl(v[3], 24)));
}

static inline void to_acts(v128_t v[BLOCK], acts *a) {
  wasm_v128_store(a->d, wasm_f32x4_mul(to_ints(v, FINE), wasm_f32x4_const_splat(0x1p112f)));
  v128_t start = wasm_i32x4_const_splat(0);
#if STEP == 4
  for (int j = 0; j < BLOCK; j += 4) wasm_v128_store(a->x + 4 * j, bytes(v + j));
  if (g_flip) {
    for (int j = 0; j < BLOCK; j++) start = wasm_i32x4_sub(start, v[j]);
    start = wasm_i32x4_shl(wasm_i32x4_add(start, wasm_i32x4_const_splat((int32_t)(BLOCK * 0x4b400000u))), 7);
  }
#else
  for (int j = 0; j < BLOCK; j += 2)
    wasm_v128_store(a->x + 4 * j, wasm_v128_or(wasm_v128_and(v[j], wasm_i32x4_const_splat(0xffff)), wasm_i32x4_shl(v[j + 1], 16)));
#endif
  wasm_v128_store(a->start, start);
}

// Four values of each of four rows, as the kernels read them.
static inline void store_weights(int8_t *to, v128_t v) {
#if STEP == 4
  v = wasm_v128_xor(v, wasm_u8x16_splat(g_flip));
#else
  v = wasm_i16x8_shuffle(v, v, 0, 2, 4, 6, 1, 3, 5, 7);
#endif
  wasm_v128_store(to, v);
}

static inline void to_weights(v128_t v[BLOCK], weights *w) {
  const v128_t d = wasm_f32x4_mul(to_ints(v, 127), wasm_f32x4_const_splat(0x1p-112f));
  const v128_t h = wasm_u32x4_shr(wasm_i32x4_add(d, wasm_i32x4_const_splat(0x1000)), 13);
  wasm_v128_store64_lane(w->d, wasm_u16x8_narrow_i32x4(h, h), 0);
  for (int j = 0; j < BLOCK; j += 4) store_weights(w->w + ROWS * j, bytes(v + j));
}

// ---- the two kernels ----

// Eight weight rows by four columns, f[column][rows]. Two vectors of weights are in hand,
// and each column's next values are multiplied with both.
static __attribute__((noinline)) void by_four(int64_t nb, const weights *w, const acts *x, v128_t f[4][2]) {
  const weights *u = w + nb;
  for (int c = 0; c < 4; c++) f[c][0] = f[c][1] = wasm_f32x4_const_splat(0);
  for (int64_t n = 0; n < nb; n++, w++, u++, x++) {
    wide s[4][2];
    for (int c = 0; c < 4; c++) s[c][0] = s[c][1] = START(x->start + c);
#pragma clang loop unroll(disable)
    for (int j = 0; j < BLOCK; j += SPAN) {
      const wide v0 = WEIGHTS(w->w + ROWS * j), v1 = WEIGHTS(u->w + ROWS * j);
#ifdef __wasm_relaxed_simd__
      const v128_t a = wasm_v128_load(x->x + 4 * j);
#define VALUES(c) wasm_i32x4_shuffle(a, a, c, c, c, c)
#else
#define VALUES(c) SPLAT(x->x + 4 * j + c * STEP)
#endif
#define COLUMN(c)                  \
  do {                             \
    const wide r = VALUES(c);      \
    s[c][0] = DOT(s[c][0], r, v0); \
    s[c][1] = DOT(s[c][1], r, v1); \
  } while (0)
      COLUMN(0);
      COLUMN(1);
      COLUMN(2);
      COLUMN(3);
    }
    const v128_t d0 = wasm_i32x4_shl(wasm_u32x4_load16x4(w->d), 13), d1 = wasm_i32x4_shl(wasm_u32x4_load16x4(u->d), 13);
    for (int c = 0; c < 4; c++) {
      const v128_t d = wasm_v128_load32_splat(x->d + c);
      f[c][0] = FMA(wasm_f32x4_convert_i32x4(TOTAL(s[c][0])), wasm_f32x4_mul(d0, d), f[c][0]);
      f[c][1] = FMA(wasm_f32x4_convert_i32x4(TOTAL(s[c][1])), wasm_f32x4_mul(d1, d), f[c][1]);
    }
  }
}

// `g` times four weight rows, `stride` blocks apart, by one column.
static inline __attribute__((always_inline)) void by_col(int g, int64_t nb, const weights *w, int64_t stride, const acts *x, v128_t *f) {
  for (int k = 0; k < g; k++) f[k] = wasm_f32x4_const_splat(0);
  for (int64_t n = 0; n < nb; n++, w++) {
    const acts *a = x + n / 4;
    const act *p = a->x + n % 4 * STEP;
    wide s[4];
    for (int k = 0; k < g; k++) s[k] = START(a->start + n % 4);
    for (int j = 0; j < BLOCK; j += SPAN) {
      const wide v = SPLAT(p + 4 * j);
      for (int k = 0; k < g; k++) s[k] = DOT(s[k], v, WEIGHTS(w[k * stride].w + ROWS * j));
    }
    const v128_t d = wasm_v128_load32_splat(a->d + n % 4);
    for (int k = 0; k < g; k++)
      f[k] = FMA(wasm_f32x4_convert_i32x4(TOTAL(s[k])), wasm_f32x4_mul(wasm_i32x4_shl(wasm_u32x4_load16x4(w[k * stride].d), 13), d), f[k]);
  }
}

// All of `groups` times four rows by one column, four floats a group.
static void one_col(int64_t groups, int64_t nb, const weights *w, const acts *x, float *out) {
  int64_t g = 0;
  v128_t f[4];
  for (; g + 4 <= groups; g += 4) {
    by_col(4, nb, w + g * nb, nb, x, f);
    for (int k = 0; k < 4; k++) wasm_v128_store(out + 4 * (g + k), f[k]);
  }
  for (; g < groups; g++) {
    by_col(1, nb, w + g * nb, nb, x, f);
    wasm_v128_store(out + 4 * g, f[0]);
  }
}

// Columns `at` to `at` + 3 of a float matrix, zeros past the end.
static void four_acts(const char *data, size_t stride, int64_t at, int64_t cols, int64_t nb, acts *out) {
  for (int64_t b = 0; b < nb; b++) {
    const float *run[4];
    v128_t v[BLOCK];
    for (int k = 0; k < 4; k++) run[k] = at + k < cols ? (const float *)(data + (at + k) * stride) + b * BLOCK : g_none;
    across(run, v);
    to_acts(v, out++);
  }
}

// One column, four blocks to an `acts`.
static void one_acts(const float *x, int64_t nb, acts *out) {
  for (int64_t b = 0; b < nb; b += 4) {
    const float *run[4];
    v128_t v[BLOCK];
    for (int k = 0; k < 4; k++) run[k] = b + k < nb ? x + (b + k) * BLOCK : g_none;
    across(run, v);
    to_acts(v, out++);
  }
}

// ---- curves ----

// e to the x for x up to 0, a ten thousandth off at most.
static inline v128_t expo(v128_t x) {
  const v128_t magic = wasm_f32x4_const_splat(12582912.0f);
  const v128_t t = wasm_f32x4_mul(wasm_f32x4_pmax(wasm_f32x4_const_splat(-80.0f), x), wasm_f32x4_const_splat(1.44269504f));
  const v128_t z = wasm_f32x4_add(t, magic), f = wasm_f32x4_sub(t, wasm_f32x4_sub(z, magic));
  v128_t p = FMA(wasm_f32x4_const_splat(0.055171011f), f, wasm_f32x4_const_splat(0.242611198f));
  p = FMA(p, f, wasm_f32x4_const_splat(0.693261079f));
  p = FMA(p, f, wasm_f32x4_const_splat(0.999928074f));
  return wasm_f32x4_mul(p, wasm_i32x4_add(wasm_i32x4_shl(z, 23), wasm_i32x4_const_splat(0x3f800000)));
}

// ---- attention ----

static int64_t blocks(int64_t n) { return (n + BLOCK - 1) / BLOCK; }
static int64_t groups_of(int64_t rows) { return (rows + PAIR - 1) / PAIR * (PAIR / ROWS); }

// The keys of a head, a row for each of `m` positions, and its values, a row for each of `d`
// dimensions. Those of a position are `ks` and `vs` bytes after the ones before.
static void pack_head(const char *k, size_t ks, const char *v, size_t vs, int64_t d, int64_t m, weights *pk, weights *pv) {
  v128_t t[BLOCK];
  for (int64_t r = 0; r < groups_of(m) * ROWS; r += ROWS)
    for (int64_t b = 0; b < d; b += BLOCK) {
      const float *run[ROWS];
      for (int i = 0; i < ROWS; i++) run[i] = r + i < m ? (const float *)(k + (r + i) * ks) + b : g_none;
      across(run, t);
      to_weights(t, pk++);
    }
  for (int64_t r = 0; r < d; r += ROWS)
    for (int64_t b = 0; b < m; b += BLOCK) {
      for (int j = 0; j < BLOCK; j++) t[j] = b + j < m ? wasm_v128_load((const float *)(v + (b + j) * vs) + r) : wasm_f32x4_const_splat(0);
      to_weights(t, pv++);
    }
}

// What four queries take of the values. `score` has a vector of theirs for each of `m`
// positions, and room up to a whole block, `top` the largest. A run of `d` floats for each
// of the first `cols` queries, `stride` bytes apart.
static void attended(v128_t *score, int64_t m, v128_t top, float scale, const weights *pv, int64_t d, acts *y, int64_t cols, char *out, size_t stride) {
  const int64_t vb = blocks(m);
  v128_t sum = wasm_f32x4_const_splat(0), f[4][2];
  for (int64_t i = m; i < vb * BLOCK; i++) score[i] = wasm_f32x4_const_splat(-1e30f);
  for (int64_t b = 0; b < vb; b++) {
    v128_t e[BLOCK];
    for (int j = 0; j < BLOCK; j++) {
      e[j] = expo(wasm_f32x4_mul(wasm_f32x4_sub(score[b * BLOCK + j], top), wasm_f32x4_splat(scale)));
      sum = wasm_f32x4_add(sum, e[j]);
    }
    to_acts(e, y + b);
  }
  for (int64_t b = 0; b < vb; b++) wasm_v128_store(y[b].d, wasm_f32x4_div(wasm_v128_load(y[b].d), sum));
  for (int64_t r = 0; r < d; r += PAIR) {
    by_four(vb, pv + r / ROWS * vb, y, f);
    for (int64_t c = 0; c < 4 && c < cols; c++) memcpy((float *)(out + c * stride) + r, f[c], sizeof f[c]);
  }
}
