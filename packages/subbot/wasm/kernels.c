// Matrix products and attention for whisper.cpp on one WASM SIMD thread.
//
// ggml's own WASM path takes one weight row and one activation column at a time and
// widens both again for every pair, and its attention is in floating point. Nine tenths
// of a window went there. Here everything is multiplied as integers, in blocks of 32
// values with a scale each, which is ggml's q8_0. The weights are laid out once, as the
// model is read: four rows side by side, so that no product ends in a sum across a
// vector. The encoder takes eight rows by four columns at a time, the decoder, which has
// one column, sixteen rows by that.
//
// There are three builds of this file, and engine.ts asks the browser which one is right.
// Plain SIMD multiplies 16-bit values in pairs. BYTES multiplies bytes and adds two
// products in 16 bits, which is faster on ARM alone. Relaxed SIMD has the byte dot product,
// one instruction on newer processors, which leaves open what a second factor over 127
// means: ARM takes it as signed and x86 as unsigned, where the weights are moved up by 128.
// Older x86 processors cannot hold such sums and get the plain build.
//
// whisper.patch calls subbot_pack for every tensor it reads, subbot_keep_cross when the
// decoder's view of the audio is ready, and the others before ggml's code. Whatever they
// do not take (they return false) goes on to ggml's code.
#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <wasm_simd128.h>

#include "ggml.h"
#include "ggml-cpu-impl.h"
#include "simd.h"

#define BLOCK 32 // values that share a scale
#define ROWS 4   // weight rows side by side
#define PAIR 8   // weight rows a kernel takes
#define TILE 32  // weight rows kept in the cache while the columns go past
#define TAPS 3   // positions a convolution looks at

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

// ---- 8-bit weights ----

// The weights of a convolution of three positions, half floats or whole ones, become a row
// for each channel out: all channels in of the first position, then of the second and third.
static int64_t padded(int64_t n) { return (n + BLOCK - 1) & ~(int64_t)(BLOCK - 1); }
static float weight(const struct ggml_tensor *t, int64_t row, int64_t i) {
  const void *w = (const char *)t->data + row * t->nb[2];
  return t->type == GGML_TYPE_F16 ? half(((const uint16_t *)w)[i]) : ((const float *)w)[i];
}
static void pack_conv(struct ggml_tensor *t) {
  const int64_t in = t->ne[1], n = TAPS * padded(in);
  float *rows = scratch(0, ROWS * n * sizeof(float));
  weights *out = t->data;
  if (!rows) return;
  memset(rows, 0, ROWS * n * sizeof(float));
  for (int64_t r = 0; r < t->ne[2]; r += ROWS) {
    for (int k = 0; k < ROWS; k++)
      for (int64_t i = 0; i < in * TAPS; i++)
        rows[k * n + i % TAPS * padded(in) + i / TAPS] = weight(t, r + k, i);
    for (int64_t b = 0; b < n; b += BLOCK) {
      const float *run[ROWS];
      v128_t v[BLOCK];
      for (int k = 0; k < ROWS; k++) run[k] = rows + k * n + b;
      across(run, v);
      to_weights(v, out++);
    }
  }
  t->extra = g_buf;
}

// Lays the rows of a q8_0 matrix out for the kernels, in place. What is left over a
// multiple of eight stays as it was.
void subbot_pack(struct ggml_tensor *t) {
  const bool floats = t->type == GGML_TYPE_F16 || t->type == GGML_TYPE_F32;
  if (floats && t->ne[0] == TAPS && t->ne[1] >= BLOCK && t->ne[2] % PAIR == 0) pack_conv(t);
  if (t->type != GGML_TYPE_Q8_0) return;
  const int64_t nb = t->ne[0] / BLOCK;
  q8_block *in = scratch(0, nb * sizeof(weights));
  if (!in) return;
  for (int64_t r = 0; r < (t->ne[1] & ~(int64_t)(PAIR - 1)); r += ROWS) {
    weights *out = (weights *)((char *)t->data + r * t->nb[1]);
    memcpy(in, out, nb * sizeof(weights));
    for (int64_t b = 0; b < nb; b++, out++) {
      for (int k = 0; k < ROWS; k++) out->d[k] = in[k * nb + b].d;
      for (int j = 0; j < BLOCK; j += 16) {
        v128_t v[ROWS];
        for (int k = 0; k < ROWS; k++) v[k] = wasm_v128_load(in[k * nb + b].q + j);
        turn(v);
        for (int k = 0; k < ROWS; k++) store_weights(out->w + ROWS * (j + 4 * k), v[k]);
      }
    }
  }
  t->extra = g_buf; // any address: it is laid out
}

static void row_floats(const struct ggml_tensor *t, int64_t r, float *out) {
  const int64_t nb = t->ne[0] / BLOCK, k = r % ROWS;
  if (r >= (t->ne[1] & ~(int64_t)(PAIR - 1))) {
    const q8_block *q = (const q8_block *)((const char *)t->data + r * t->nb[1]);
    for (int64_t b = 0; b < nb; b++)
      for (int j = 0; j < BLOCK; j++) *out++ = q[b].q[j] * half(q[b].d);
    return;
  }
  const weights *w = (const weights *)((const char *)t->data + (r - k) * t->nb[1]);
  for (int64_t b = 0; b < nb; b++)
    for (int j = 0; j < BLOCK; j++) *out++ = (int8_t)(w[b].w[(j / STEP * ROWS + k) * STEP + j % STEP] ^ g_flip) * half(w[b].d[k]);
}

// Looks up rows of a laid out matrix: the decoder's words.
bool subbot_get_rows(const struct ggml_compute_params *params, struct ggml_tensor *dst) {
  const struct ggml_tensor *a = dst->src[0], *i = dst->src[1];
  if (!a->extra || a->type != GGML_TYPE_Q8_0) return false;
  if (params->ith) return true;
  for (int64_t c = 0; c < i->ne[0]; c++) row_floats(a, ((const int32_t *)i->data)[c], (float *)((char *)dst->data + c * dst->nb[1]));
  return true;
}

// Rows `gap[0]` to `gap[1]` of the words' table are not there yet, and one column of
// products with it leaves those as they are.
static const struct ggml_tensor *g_words;
static const int *g_gap;
void subbot_words(const struct ggml_tensor *words, const int *gap) {
  g_words = words;
  g_gap = gap;
}

static bool mul_q8(const struct ggml_tensor *w, const struct ggml_tensor *x, struct ggml_tensor *dst) {
  const int64_t n = w->ne[0], cols = x->ne[1], nb = n / BLOCK, rows = w->ne[1] & ~(int64_t)(PAIR - 1);
  const int64_t to = w == g_words ? g_gap[0] : 0, from = w == g_words ? g_gap[1] : 0;
  // A last group of two columns or more is padded to four; one goes by itself.
  const int64_t groups = (cols + 2) / 4;
  acts *packed = scratch(0, (groups + 1) * nb * sizeof(acts));
  float *row = scratch(1, n * sizeof(float));
  if (!packed || !row) return false;
  const weights *data = w->data;

  for (int64_t g = 0; g < groups; g++) four_acts(x->data, x->nb[1], g * 4, cols, nb, packed + g * nb);
  for (int64_t t = 0; t < rows; t += TILE)
    for (int64_t g = 0; g < groups; g++)
      for (int64_t r = t; r < t + TILE && r < rows; r += PAIR) {
        v128_t f[4][2];
        by_four(nb, data + r / ROWS * nb, packed + g * nb, f);
        for (int64_t c = 0; c < 4 && g * 4 + c < cols; c++) memcpy((float *)((char *)dst->data + (g * 4 + c) * dst->nb[1]) + r, f[c], sizeof f[c]);
      }
  for (int64_t c = groups * 4; c < cols; c++) {
    one_acts((const float *)((const char *)x->data + c * x->nb[1]), nb, packed);
    float *out = (float *)((char *)dst->data + c * dst->nb[1]);
    one_col(to / ROWS, nb, data, packed, out);
    one_col((rows - from) / ROWS, nb, data + from / ROWS * nb, packed, out + from);
  }
  for (int64_t r = rows; r < w->ne[1]; r++) {
    row_floats(w, r, row);
    for (int64_t c = 0; c < cols; c++) {
      const float *y = (const float *)((const char *)x->data + c * x->nb[1]);
      float sum = 0;
      for (int64_t i = 0; i < n; i++) sum += row[i] * y[i];
      ((float *)((char *)dst->data + c * dst->nb[1]))[r] = sum;
    }
  }
  return true;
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

// ggml's GELU, the one with tanh in it, worked out where ggml looks it up.
static inline v128_t gelu(v128_t x) {
  const v128_t one = wasm_f32x4_const_splat(1), a = wasm_f32x4_abs(x);
  const v128_t y = wasm_f32x4_mul(a, FMA(wasm_f32x4_mul(a, a), wasm_f32x4_const_splat(-0.0713548163f), wasm_f32x4_const_splat(-1.59576912f)));
  const v128_t t = expo(y);
  return wasm_f32x4_div(wasm_f32x4_mul(x, wasm_v128_bitselect(t, one, wasm_f32x4_lt(x, wasm_f32x4_const_splat(0)))), wasm_f32x4_add(one, t));
}

bool subbot_gelu(const struct ggml_compute_params *params, struct ggml_tensor *dst) {
  const struct ggml_tensor *x = dst->src[0];
  const int64_t n = x->ne[0] * x->ne[1];
  if (x->type != GGML_TYPE_F32 || n % 4 || x->ne[2] != 1 || x->ne[3] != 1 || x->nb[1] != x->ne[0] * sizeof(float) || dst->nb[1] != x->nb[1]) return false;
  if (params->ith) return true;
  for (int64_t i = 0; i < n; i += 4) wasm_v128_store((float *)dst->data + i, gelu(wasm_v128_load((const float *)x->data + i)));
  return true;
}

// Four floats at `i` of `n`, -1e30 past the end.
static inline v128_t four(const float *x, int i, int n) {
  if (i + 4 <= n) return wasm_v128_load(x + i);
  float f[4] = {-1e30f, -1e30f, -1e30f, -1e30f};
  memcpy(f, x + i, (n - i) * sizeof(float));
  return wasm_v128_load(f);
}
static inline void put(float *x, int i, int n, v128_t v) {
  if (i + 4 <= n) wasm_v128_store(x + i, v);
  else memcpy(x + i, &v, (n - i) * sizeof(float));
}

// Where the largest of `x` is.
int subbot_top(const float *x, int n) {
  v128_t m = wasm_f32x4_splat(x[0]);
  for (int i = 0; i < n; i += 4) m = wasm_f32x4_pmax(m, four(x, i, n));
  float f[4], top;
  wasm_v128_store(f, m);
  top = f[0];
  for (int k = 1; k < 4; k++) top = top < f[k] ? f[k] : top;
  int i = 0;
  while (i + 4 <= n && !wasm_v128_any_true(wasm_f32x4_eq(wasm_v128_load(x + i), wasm_f32x4_splat(top)))) i += 4;
  while (i < n - 1 && x[i] != top) i++;
  return i;
}

// The log of the softmax of `x`, and e to the power of that.
void subbot_logprobs(const float *x, int n, float *out) {
  const float top = x[subbot_top(x, n)];
  v128_t sum = wasm_f32x4_const_splat(0);
  for (int i = 0; i < n; i += 4) sum = wasm_f32x4_add(sum, expo(wasm_f32x4_sub(four(x, i, n), wasm_f32x4_splat(top))));
  float f[4];
  wasm_v128_store(f, sum);
  const v128_t all = wasm_f32x4_splat(logf(f[0] + f[1] + f[2] + f[3]) + top);
  for (int i = 0; i < n; i += 4) put(out, i, n, wasm_f32x4_sub(four(x, i, n), all));
}
void subbot_probs(const float *x, int n, float *out) {
  for (int i = 0; i < n; i += 4) put(out, i, n, expo(four(x, i, n)));
}

// ---- the two convolutions ----

// `x` has `n` positions of `in` channels, a multiple of a block, and one of zeros on
// either side. Every `stride`th with its two neighbours is a column for the kernels.
static bool conv(const struct ggml_tensor *w, const struct ggml_tensor *b, float *x, int64_t n, int64_t in, int stride, float *out) {
  const int64_t rows = w->ne[2], cols = n / stride;
  struct ggml_tensor m = *w, y = *w, d = *w;
  m.ne[0] = y.ne[0] = TAPS * in, m.ne[1] = d.ne[0] = rows, y.ne[1] = d.ne[1] = cols;
  y.data = x, y.nb[1] = stride * in * sizeof(float);
  d.data = out, d.nb[1] = rows * sizeof(float);
  if (!mul_q8(&m, &y, &d)) return false;
  for (int64_t c = 0; c < cols; c++)
    for (int64_t r = 0; r < rows; r += 4, out += 4) wasm_v128_store(out, gelu(wasm_f32x4_add(wasm_v128_load(out), wasm_v128_load((const float *)b->data + r))));
  return true;
}

// The spectrogram, a row for each band, to what the encoder takes: a row for each position.
void subbot_conv(struct ggml_tensor *dst, int ith, int nth, void *user) {
  const struct ggml_tensor *mel = dst->src[0], *w1 = dst->src[1], *b1 = dst->src[2], *w2 = dst->src[3], *b2 = dst->src[4];
  const int64_t n = mel->ne[0], bands = mel->ne[1], in = padded(bands), mid = w1->ne[2];
  (void)nth, (void)user;
  if (ith) return;
  float *x = scratch(2, (n + 2) * (in + mid) * sizeof(float)), *y = x + (n + 2) * in;
  if (!x || !w1->extra || !w2->extra) abort();
  memset(x, 0, (n + 2) * in * sizeof(float));
  for (int64_t k = 0; k < bands; k++)
    for (int64_t i = 0; i < n; i++) x[(i + 1) * in + k] = ((const float *)mel->data)[k * n + i];
  memset(y, 0, mid * sizeof(float)), memset(y + (n + 1) * mid, 0, mid * sizeof(float));
  if (!conv(w1, b1, x, n, in, 1, y + mid) || !conv(w2, b2, y, n, mid, 2, dst->data)) abort();
}

// ---- attention ----

static int64_t blocks(int64_t n) { return (n + BLOCK - 1) / BLOCK; }
static int64_t groups_of(int64_t rows) { return (rows + PAIR - 1) / PAIR * (PAIR / ROWS); }

// The keys of a head, a row for each position, and its values, a row for each dimension.
static void pack_head(const struct ggml_tensor *k, const struct ggml_tensor *v, int64_t h, weights *pk, weights *pv) {
  const int64_t d = k->ne[0], m = k->ne[1];
  const char *kd = (const char *)k->data + h * k->nb[2], *vd = (const char *)v->data + h * v->nb[2];
  v128_t t[BLOCK];
  for (int64_t r = 0; r < groups_of(m) * ROWS; r += ROWS)
    for (int64_t b = 0; b < d; b += BLOCK) {
      const float *run[ROWS];
      for (int i = 0; i < ROWS; i++) run[i] = r + i < m ? (const float *)(kd + (r + i) * k->nb[1]) + b : g_none;
      across(run, t);
      to_weights(t, pk++);
    }
  for (int64_t r = 0; r < d; r += ROWS)
    for (int64_t b = 0; b < m; b += BLOCK) {
      for (int j = 0; j < BLOCK; j++) t[j] = b + j < m ? wasm_v128_load((const float *)(vd + (b + j) * v->nb[1]) + r) : wasm_f32x4_const_splat(0);
      to_weights(t, pv++);
    }
}

// The decoder looks at the same keys and values for every word, `m` positions of `state`
// floats a layer: they are laid out once, where they are.
void subbot_keep_cross(struct ggml_tensor *k, struct ggml_tensor *v, int64_t layers, int64_t heads, int64_t state, int64_t m) {
  const int64_t d = state / heads, kn = groups_of(m) * (d / BLOCK), vn = d / ROWS * blocks(m);
  weights *pk = scratch(3, heads * (kn + vn) * sizeof(weights)), *pv = pk + heads * kn;
  k->extra = NULL;
  if (!pk || m < BLOCK || d % BLOCK || k->type != GGML_TYPE_F32) return;
  for (int64_t l = 0; l < layers; l++) {
    struct ggml_tensor a = *k, b = *v;
    a.data = (char *)k->data + l * m * state * sizeof(float), b.data = (char *)v->data + l * m * state * sizeof(float);
    a.ne[0] = d, a.ne[1] = m, a.nb[1] = b.nb[1] = state * sizeof(float), a.nb[2] = b.nb[2] = d * sizeof(float);
    for (int64_t h = 0; h < heads; h++) pack_head(&a, &b, h, pk + h * kn, pv + h * vn);
    memcpy(a.data, pk, heads * kn * sizeof(weights));
    memcpy(b.data, pv, heads * vn * sizeof(weights));
  }
  k->extra = g_buf;
}

bool subbot_attention(const struct ggml_compute_params *params, struct ggml_tensor *dst) {
  const struct ggml_tensor *q = dst->src[0], *k = dst->src[1], *v = dst->src[2];
  const int64_t d = q->ne[0], n = q->ne[1], heads = q->ne[2], m = k->ne[1];
  float scale, cap;
  memcpy(&scale, dst->op_params, sizeof scale);
  memcpy(&cap, dst->op_params + 2, sizeof cap);
  if (dst->src[3] || cap != 0 || d % BLOCK || v->ne[0] != d || k->ne[2] != heads || q->ne[3] != 1) return false;
  if (q->type != GGML_TYPE_F32 || k->type != GGML_TYPE_F32 || v->type != GGML_TYPE_F32) return false;
  if (params->ith) return true;
  const int64_t kb = d / BLOCK, kg = groups_of(m), vb = blocks(m), vg = d / ROWS;
  const int64_t groups = (n + 2) / 4, all = vb * BLOCK;
  const bool kept = k->view_src && k->view_src->extra;
  if (!kept && n < 4) return false; // laying out would cost more than it saves
  weights *mine = scratch(0, (kg * kb + vg * vb) * sizeof(weights));
  acts *x = scratch(1, (kb + vb) * sizeof(acts)), *y = x + kb;
  v128_t *score = scratch(2, all * sizeof(v128_t));
  if (!mine || !x || !score) return false;

  for (int64_t h = 0; h < heads; h++) {
    const char *qd = (const char *)q->data + h * q->nb[2];
    char *out = (char *)dst->data + h * dst->nb[1];
    const weights *pk = kept ? (const weights *)k->data + h * kg * kb : mine;
    const weights *pv = kept ? (const weights *)v->data + h * vg * vb : mine + kg * kb;
    if (!kept) pack_head(k, v, h, mine, mine + kg * kb);
    for (int64_t g = 0; g < groups; g++) {
      four_acts(qd, q->nb[1], g * 4, n, kb, x);
      v128_t top = wasm_f32x4_const_splat(-1e30f), sum = wasm_f32x4_const_splat(0), f[4][2];
      for (int64_t r = 0; r < kg; r += 2) {
        by_four(kb, pk + r * kb, x, f);
        for (int h2 = 0; h2 < 2; h2++) {
          v128_t t[4] = {f[0][h2], f[1][h2], f[2][h2], f[3][h2]};
          turn(t);
          for (int64_t i = 0, p = (r + h2) * ROWS; i < 4 && p + i < m; i++) {
            score[p + i] = t[i];
            top = wasm_f32x4_pmax(top, t[i]);
          }
        }
      }
      for (int64_t i = m; i < all; i++) score[i] = wasm_f32x4_const_splat(-1e30f);
      for (int64_t b = 0; b < vb; b++) {
        v128_t e[BLOCK];
        for (int j = 0; j < BLOCK; j++) {
          e[j] = expo(wasm_f32x4_mul(wasm_f32x4_sub(score[b * BLOCK + j], top), wasm_f32x4_splat(scale)));
          sum = wasm_f32x4_add(sum, e[j]);
        }
        to_acts(e, y + b);
      }
      for (int64_t b = 0; b < vb; b++) wasm_v128_store(y[b].d, wasm_f32x4_div(wasm_v128_load(y[b].d), sum));
      for (int64_t r = 0; r < vg; r += 2) {
        by_four(vb, pv + r * vb, y, f);
        for (int64_t c = 0; c < 4 && g * 4 + c < n; c++) memcpy((float *)(out + (g * 4 + c) * dst->nb[2]) + r * ROWS, f[c], sizeof f[c]);
      }
    }
    for (int64_t c = groups * 4; c < n; c++) {
      float *s = (float *)score;
      one_acts((const float *)(qd + c * q->nb[1]), kb, x);
      one_col(kg, kb, pk, x, s);
      for (int64_t i = m; i < all; i++) s[i] = -1e30f;
      v128_t top[4] = {score[0]}, sum[4] = {wasm_f32x4_const_splat(0)};
      for (int64_t i = 1; i < all / 4; i++) top[0] = wasm_f32x4_pmax(top[0], score[i]);
      top[1] = top[2] = top[3] = top[0];
      turn(top);
      top[0] = wasm_f32x4_pmax(wasm_f32x4_pmax(top[0], top[1]), wasm_f32x4_pmax(top[2], top[3]));
      for (int64_t i = 0; i < all / 4; i++) {
        score[i] = expo(wasm_f32x4_mul(wasm_f32x4_sub(score[i], top[0]), wasm_f32x4_splat(scale)));
        sum[0] = wasm_f32x4_add(sum[0], score[i]);
      }
      sum[1] = sum[2] = sum[3] = sum[0];
      turn(sum);
      sum[0] = wasm_f32x4_add(wasm_f32x4_add(sum[0], sum[1]), wasm_f32x4_add(sum[2], sum[3]));
      for (int64_t i = 0; i < all / 4; i++) score[i] = wasm_f32x4_div(score[i], sum[0]);
      one_acts(s, vb, y);
      one_col(vg, vb, pv, y, (float *)(out + c * dst->nb[2]));
    }
  }
  return true;
}

bool subbot_mul_mat(const struct ggml_compute_params *params, struct ggml_tensor *dst) {
  const struct ggml_tensor *a = dst->src[0], *b = dst->src[1];
  if (a->ne[2] != 1 || a->ne[3] != 1 || b->ne[2] != 1 || b->ne[3] != 1) return false;
  if (dst->type != GGML_TYPE_F32 || dst->nb[0] != sizeof(float)) return false;
  if (a->nb[0] != ggml_type_size(a->type) || b->nb[0] != ggml_type_size(b->type)) return false;
  if (a->type != GGML_TYPE_Q8_0 || !a->extra || b->type != GGML_TYPE_F32) return false;
  return params->ith || mul_q8(a, b, dst); // one thread does it all
}
