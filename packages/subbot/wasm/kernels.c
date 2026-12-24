// Matrix products for whisper.cpp on one WASM SIMD thread.
//
// ggml's own WASM path takes one weight row and one activation column at a time: it
// sign-extends both again for every pair, reads each block's scale through a 64K entry
// table and converts half floats a lane at a time. Four fifths of a window went there.
// Here the activations are quantised and laid out once per product. The encoder's
// products take eight columns against each weight row, the decoder's single column
// takes four rows at a time, and the convolutions are a plain float product.
//
// The arithmetic is ggml's: 8-bit weights and activations in blocks of 32 with a scale
// each, summed as integers inside a block. Only the order of the float additions
// differs. whisper.patch has ggml_compute_forward_mul_mat call subbot_mul_mat first;
// whatever it does not take (returns false) goes on to ggml's code.
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <wasm_simd128.h>

#include "ggml.h"
#include "ggml-cpu-impl.h"

#define BLOCK 32
#define COLS 8  // activation columns a kernel takes
#define TILE 32 // weight rows kept in the cache while the columns go past

typedef struct {
  uint16_t d;
  int8_t q[BLOCK];
} q8_block;
_Static_assert(sizeof(q8_block) == 34, "ggml's q8_0 block");

// Scratch for the packed side, kept between calls and grown when a window needs more.
static _Thread_local void *g_buf[2];
static _Thread_local size_t g_cap[2];
static void *scratch(int i, size_t n) {
  if (n > g_cap[i]) {
    free(g_buf[i]);
    g_buf[i] = aligned_alloc(16, (n + 15) & ~(size_t)15);
    g_cap[i] = g_buf[i] ? n : 0;
  }
  return g_buf[i];
}

// Half to float by scaling the exponent, right for subnormals too.
static inline float half(uint16_t h) {
  union {
    uint32_t u;
    float f;
  } v = {(uint32_t)(h & 0x7fff) << 13};
  v.f *= 0x1p112f;
  return h & 0x8000 ? -v.f : v.f;
}
static inline v128_t half4(v128_t h) {
  const v128_t sign = wasm_v128_and(h, wasm_i32x4_const_splat(0x8000));
  const v128_t mag = wasm_i32x4_shl(wasm_v128_xor(h, sign), 13);
  return wasm_v128_or(wasm_f32x4_mul(mag, wasm_f32x4_const_splat(0x1p112f)), wasm_i32x4_shl(sign, 16));
}

// ---- 8-bit weights ----

// One column of floats as int16s in [-127, 127], a scale for every block.
static void quantize(const float *x, int64_t n, int16_t *q, float *d) {
  const v128_t magic = wasm_f32x4_const_splat(12582912.0f); // rounds to nearest in the low bits
  for (int64_t b = 0; b < n / BLOCK; b++, x += BLOCK, q += BLOCK) {
    v128_t m = wasm_f32x4_abs(wasm_v128_load(x));
    for (int j = 4; j < BLOCK; j += 4) m = wasm_f32x4_pmax(m, wasm_f32x4_abs(wasm_v128_load(x + j)));
    m = wasm_f32x4_pmax(m, wasm_i32x4_shuffle(m, m, 2, 3, 0, 1));
    m = wasm_f32x4_pmax(m, wasm_i32x4_shuffle(m, m, 1, 0, 3, 2));
    const float s = wasm_f32x4_extract_lane(m, 0) / 127.0f;
    const v128_t inv = wasm_f32x4_splat(s ? 1.0f / s : 0.0f);
    d[b] = s;
    for (int j = 0; j < BLOCK; j += 8) {
      const v128_t lo = wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(x + j), inv), magic);
      const v128_t hi = wasm_f32x4_add(wasm_f32x4_mul(wasm_v128_load(x + j + 4), inv), magic);
      wasm_v128_store(q + j, wasm_i16x8_narrow_i32x4(wasm_i32x4_sub(lo, magic), wasm_i32x4_sub(hi, magic)));
    }
  }
}

// Eight columns, `n` apart in `q`, interleaved by pairs: one i32x4.dot against a
// repeated weight pair is then a sum for each of four columns.
static void interleave(const int16_t *q, int64_t n, int16_t *out) {
  for (int64_t i = 0; i < n; i += 8, out += 8 * COLS) {
    for (int h = 0; h < 2; h++) {
      const int16_t *c = q + 4 * h * n + i;
      const v128_t a0 = wasm_v128_load(c), a1 = wasm_v128_load(c + n);
      const v128_t a2 = wasm_v128_load(c + 2 * n), a3 = wasm_v128_load(c + 3 * n);
      const v128_t t0 = wasm_i32x4_shuffle(a0, a1, 0, 4, 1, 5), t1 = wasm_i32x4_shuffle(a0, a1, 2, 6, 3, 7);
      const v128_t t2 = wasm_i32x4_shuffle(a2, a3, 0, 4, 1, 5), t3 = wasm_i32x4_shuffle(a2, a3, 2, 6, 3, 7);
      wasm_v128_store(out + 8 * h, wasm_i64x2_shuffle(t0, t2, 0, 2));
      wasm_v128_store(out + 8 * h + 16, wasm_i64x2_shuffle(t0, t2, 1, 3));
      wasm_v128_store(out + 8 * h + 32, wasm_i64x2_shuffle(t1, t3, 0, 2));
      wasm_v128_store(out + 8 * h + 48, wasm_i64x2_shuffle(t1, t3, 1, 3));
    }
  }
}

#define PAIR(p)                                                                       \
  do {                                                                                \
    const v128_t pair = wasm_i32x4_shuffle(w8, w8, p, p, p, p);                       \
    s0 = wasm_i32x4_add(s0, wasm_i32x4_dot_i16x8(wasm_v128_load(x + 16 * p), pair));     \
    s1 = wasm_i32x4_add(s1, wasm_i32x4_dot_i16x8(wasm_v128_load(x + 16 * p + 8), pair)); \
  } while (0)

// One weight row against eight interleaved columns.
static inline void row_by_cols(int64_t nb, const q8_block *w, const int16_t *x, const float *d, v128_t out[2]) {
  v128_t f0 = wasm_f32x4_const_splat(0), f1 = f0;
  for (int64_t b = 0; b < nb; b++, w++, d += COLS) {
    v128_t s0 = wasm_i32x4_const_splat(0), s1 = s0;
    for (int k = 0; k < BLOCK; k += 8, x += 8 * COLS) {
      const v128_t w8 = wasm_i16x8_load8x8(w->q + k);
      PAIR(0);
      PAIR(1);
      PAIR(2);
      PAIR(3);
    }
    const v128_t scale = wasm_f32x4_splat(half(w->d));
    f0 = wasm_f32x4_add(f0, wasm_f32x4_mul(wasm_f32x4_convert_i32x4(s0), wasm_f32x4_mul(wasm_v128_load(d), scale)));
    f1 = wasm_f32x4_add(f1, wasm_f32x4_mul(wasm_f32x4_convert_i32x4(s1), wasm_f32x4_mul(wasm_v128_load(d + 4), scale)));
  }
  out[0] = f0;
  out[1] = f1;
}

// The four lanes of each of four vectors, summed, as one vector.
static inline v128_t sums(v128_t a, v128_t b, v128_t c, v128_t d) {
  const v128_t ab = wasm_i32x4_add(wasm_i32x4_shuffle(a, b, 0, 4, 1, 5), wasm_i32x4_shuffle(a, b, 2, 6, 3, 7));
  const v128_t cd = wasm_i32x4_add(wasm_i32x4_shuffle(c, d, 0, 4, 1, 5), wasm_i32x4_shuffle(c, d, 2, 6, 3, 7));
  return wasm_i32x4_add(wasm_i64x2_shuffle(ab, cd, 0, 2), wasm_i64x2_shuffle(ab, cd, 1, 3));
}

// Four weight rows, `stride` bytes apart, against one column.
static inline v128_t rows_by_col(int64_t nb, const char *w, size_t stride, const int16_t *x, const float *d) {
  v128_t f = wasm_f32x4_const_splat(0);
  for (int64_t b = 0; b < nb; b++, w += sizeof(q8_block), x += BLOCK) {
    const q8_block *r0 = (const q8_block *)w, *r1 = (const q8_block *)(w + stride);
    const q8_block *r2 = (const q8_block *)(w + 2 * stride), *r3 = (const q8_block *)(w + 3 * stride);
    v128_t s0 = wasm_i32x4_const_splat(0), s1 = s0, s2 = s0, s3 = s0;
    for (int k = 0; k < BLOCK; k += 8) {
      const v128_t v = wasm_v128_load(x + k);
      s0 = wasm_i32x4_add(s0, wasm_i32x4_dot_i16x8(wasm_i16x8_load8x8(r0->q + k), v));
      s1 = wasm_i32x4_add(s1, wasm_i32x4_dot_i16x8(wasm_i16x8_load8x8(r1->q + k), v));
      s2 = wasm_i32x4_add(s2, wasm_i32x4_dot_i16x8(wasm_i16x8_load8x8(r2->q + k), v));
      s3 = wasm_i32x4_add(s3, wasm_i32x4_dot_i16x8(wasm_i16x8_load8x8(r3->q + k), v));
    }
    const v128_t scale = half4(wasm_i32x4_make(r0->d, r1->d, r2->d, r3->d));
    f = wasm_f32x4_add(f, wasm_f32x4_mul(wasm_f32x4_convert_i32x4(sums(s0, s1, s2, s3)), wasm_f32x4_mul(scale, wasm_f32x4_splat(d[b]))));
  }
  return f;
}

static float row_by_col(int64_t nb, const q8_block *w, const int16_t *x, const float *d) {
  float f = 0;
  for (int64_t b = 0; b < nb; b++, w++, x += BLOCK) {
    v128_t s = wasm_i32x4_const_splat(0);
    for (int k = 0; k < BLOCK; k += 8) s = wasm_i32x4_add(s, wasm_i32x4_dot_i16x8(wasm_i16x8_load8x8(w->q + k), wasm_v128_load(x + k)));
    f += (float)wasm_i32x4_extract_lane(sums(s, s, s, s), 0) * half(w->d) * d[b];
  }
  return f;
}

static bool mul_q8(const struct ggml_compute_params *params, const struct ggml_tensor *w, const struct ggml_tensor *x, struct ggml_tensor *dst) {
  const int64_t n = w->ne[0], rows = w->ne[1], cols = x->ne[1], nb = n / BLOCK;
  const size_t stride = w->nb[1];
  // A last group of four columns or more is padded to eight; fewer go one at a time.
  const int64_t groups = (cols + COLS / 2) / COLS;
  const int64_t grouped = groups * COLS < cols ? groups * COLS : cols;
  int16_t *one = scratch(0, COLS * (n * sizeof(int16_t) + nb * sizeof(float)));
  int16_t *packed = groups ? scratch(1, groups * COLS * (n * sizeof(int16_t) + nb * sizeof(float))) : one;
  if (!one || !packed) return false;
  float *scale = (float *)(one + COLS * n);
  float *scales = (float *)(packed + groups * COLS * n);
  // Threads, where there are any, share the rows.
  const int64_t r0 = rows * params->ith / params->nth & ~(int64_t)3;
  const int64_t r1 = params->ith + 1 == params->nth ? rows : rows * (params->ith + 1) / params->nth & ~(int64_t)3;

  for (int64_t g = 0; g < groups; g++) {
    for (int c = 0; c < COLS; c++) {
      const int64_t at = g * COLS + c;
      if (at < cols) quantize((const float *)((const char *)x->data + at * x->nb[1]), n, one + c * n, scale + c * nb);
      else {
        memset(one + c * n, 0, n * sizeof(int16_t));
        memset(scale + c * nb, 0, nb * sizeof(float));
      }
    }
    interleave(one, n, packed + g * COLS * n);
    for (int64_t b = 0; b < nb; b++)
      for (int c = 0; c < COLS; c++) scales[(g * nb + b) * COLS + c] = scale[c * nb + b];
  }
  for (int64_t t = r0; t < r1; t += TILE) {
    const int64_t end = t + TILE < r1 ? t + TILE : r1;
    for (int64_t g = 0; g < groups; g++) {
      char *out = (char *)dst->data + g * COLS * dst->nb[1];
      const int64_t m = grouped - g * COLS < COLS ? grouped - g * COLS : COLS;
      for (int64_t r = t; r < end; r++) {
        float f[COLS];
        v128_t v[2];
        row_by_cols(nb, (const q8_block *)((const char *)w->data + r * stride), packed + g * COLS * n, scales + g * COLS * nb, v);
        wasm_v128_store(f, v[0]);
        wasm_v128_store(f + 4, v[1]);
        for (int64_t c = 0; c < m; c++) ((float *)(out + c * dst->nb[1]))[r] = f[c];
      }
    }
  }
  for (int64_t c = grouped; c < cols; c++) {
    float *out = (float *)((char *)dst->data + c * dst->nb[1]);
    quantize((const float *)((const char *)x->data + c * x->nb[1]), n, one, scale);
    int64_t r = r0;
    for (; r + 4 <= r1; r += 4) wasm_v128_store(out + r, rows_by_col(nb, (const char *)w->data + r * stride, stride, one, scale));
    for (; r < r1; r++) out[r] = row_by_col(nb, (const q8_block *)((const char *)w->data + r * stride), one, scale);
  }
  return true;
}

// ---- float and half float ----

#define FROWS 8 // rows of the first matrix a kernel takes, two vectors
#define FCOLS 4 // of the second

static void floats(const struct ggml_tensor *t, int64_t r, float *out) {
  const char *row = (const char *)t->data + r * t->nb[1];
  const int64_t n = t->ne[0];
  if (t->type == GGML_TYPE_F32) {
    memcpy(out, row, n * sizeof(float));
    return;
  }
  const uint16_t *h = (const uint16_t *)row;
  int64_t i = 0;
  for (; i + 4 <= n; i += 4) wasm_v128_store(out + i, half4(wasm_u32x4_load16x4(h + i)));
  for (; i < n; i++) out[i] = half(h[i]);
}

// `width` rows from `r` side by side, zeros past the end: out[i * width + k].
static void pack(const struct ggml_tensor *t, int64_t r, int width, float *row, float *out) {
  const int64_t n = t->ne[0];
  for (int k = 0; k < width; k++) {
    if (r + k < t->ne[1]) floats(t, r + k, row);
    else memset(row, 0, n * sizeof(float));
    for (int64_t i = 0; i < n; i++) out[i * width + k] = row[i];
  }
}

static bool mul_few(const struct ggml_compute_params *params, const struct ggml_tensor *a, const struct ggml_tensor *b, struct ggml_tensor *dst);

static bool mul_float(const struct ggml_compute_params *params, const struct ggml_tensor *a, const struct ggml_tensor *b, struct ggml_tensor *dst) {
  const int64_t n = a->ne[0], rows = a->ne[1], cols = b->ne[1];
  // Laying out both sides costs a pass over each; a few rows or columns do not earn it back.
  if (cols < FCOLS || rows < FROWS) return mul_few(params, a, b, dst);
  const int64_t ga = (rows + FROWS - 1) / FROWS, gb = (cols + FCOLS - 1) / FCOLS;
  float *row = scratch(0, n * sizeof(float));
  float *pa = scratch(1, (ga * FROWS + gb * FCOLS) * n * sizeof(float));
  if (!row || !pa) return false;
  float *pb = pa + ga * FROWS * n;
  const int64_t g0 = ga * params->ith / params->nth, g1 = ga * (params->ith + 1) / params->nth;
  for (int64_t g = g0; g < g1; g++) pack(a, g * FROWS, FROWS, row, pa + g * FROWS * n);
  for (int64_t g = 0; g < gb; g++) pack(b, g * FCOLS, FCOLS, row, pb + g * FCOLS * n);
  for (int64_t j = 0; j < gb; j++) {
    for (int64_t g = g0; g < g1; g++) {
      const float *x = pa + g * FROWS * n, *y = pb + j * FCOLS * n;
      v128_t s[FCOLS][2];
      for (int c = 0; c < FCOLS; c++) s[c][0] = s[c][1] = wasm_f32x4_const_splat(0);
      for (int64_t i = 0; i < n; i++, x += FROWS, y += FCOLS) {
        const v128_t x0 = wasm_v128_load(x), x1 = wasm_v128_load(x + 4);
        for (int c = 0; c < FCOLS; c++) {
          const v128_t v = wasm_v128_load32_splat(y + c);
          s[c][0] = wasm_f32x4_add(s[c][0], wasm_f32x4_mul(v, x0));
          s[c][1] = wasm_f32x4_add(s[c][1], wasm_f32x4_mul(v, x1));
        }
      }
      const int64_t m = rows - g * FROWS < FROWS ? rows - g * FROWS : FROWS;
      for (int c = 0; c < FCOLS && j * FCOLS + c < cols; c++) {
        float f[FROWS];
        wasm_v128_store(f, s[c][0]);
        wasm_v128_store(f + 4, s[c][1]);
        memcpy((char *)dst->data + (j * FCOLS + c) * dst->nb[1] + g * FROWS * sizeof(float), f, m * sizeof(float));
      }
    }
  }
  return true;
}

// `x` against each of four rows, all `n` long, a multiple of four.
static inline v128_t dot4(int64_t n, const float *x, const float *const r[4]) {
  v128_t s[4][2];
  for (int k = 0; k < 4; k++) s[k][0] = s[k][1] = wasm_f32x4_const_splat(0);
  int64_t i = 0;
  for (; i + 8 <= n; i += 8) {
    const v128_t x0 = wasm_v128_load(x + i), x1 = wasm_v128_load(x + i + 4);
    for (int k = 0; k < 4; k++) {
      s[k][0] = wasm_f32x4_add(s[k][0], wasm_f32x4_mul(wasm_v128_load(r[k] + i), x0));
      s[k][1] = wasm_f32x4_add(s[k][1], wasm_f32x4_mul(wasm_v128_load(r[k] + i + 4), x1));
    }
  }
  for (; i < n; i += 4)
    for (int k = 0; k < 4; k++) s[k][0] = wasm_f32x4_add(s[k][0], wasm_f32x4_mul(wasm_v128_load(r[k] + i), wasm_v128_load(x + i)));
  for (int k = 0; k < 4; k++) s[k][0] = wasm_f32x4_add(s[k][0], s[k][1]);
  const v128_t ab = wasm_f32x4_add(wasm_i32x4_shuffle(s[0][0], s[1][0], 0, 4, 1, 5), wasm_i32x4_shuffle(s[0][0], s[1][0], 2, 6, 3, 7));
  const v128_t cd = wasm_f32x4_add(wasm_i32x4_shuffle(s[2][0], s[3][0], 0, 4, 1, 5), wasm_i32x4_shuffle(s[2][0], s[3][0], 2, 6, 3, 7));
  return wasm_f32x4_add(wasm_i64x2_shuffle(ab, cd, 0, 2), wasm_i64x2_shuffle(ab, cd, 1, 3));
}

// Few rows or few columns, which is the voice detector: the short side is held as
// floats and the other goes past it four vectors at a time, with nothing laid out.
static bool mul_few(const struct ggml_compute_params *params, const struct ggml_tensor *a, const struct ggml_tensor *b, struct ggml_tensor *dst) {
  if (params->ith) return true;
  const bool by_row = a->ne[1] < b->ne[1];
  const struct ggml_tensor *held = by_row ? a : b, *run = by_row ? b : a;
  const int64_t n = a->ne[0], m = (n + 3) & ~(int64_t)3;
  float *x = scratch(0, held->ne[1] * m * sizeof(float));
  float *y = scratch(1, 4 * m * sizeof(float));
  if (!x || !y) return false;
  for (int64_t k = 0; k < held->ne[1]; k++) {
    for (int64_t i = n; i < m; i++) x[k * m + i] = 0;
    floats(held, k, x + k * m);
  }
  for (int64_t i = 0; i < run->ne[1]; i += 4) {
    const int64_t w = run->ne[1] - i < 4 ? run->ne[1] - i : 4;
    const float *r[4];
    for (int64_t k = 0; k < 4; k++) {
      r[k] = y + k * m;
      if (k >= w) r[k] = r[0];
      else if (run->type == GGML_TYPE_F32 && n == m) r[k] = (const float *)((const char *)run->data + (i + k) * run->nb[1]);
      else {
        for (int64_t j = n; j < m; j++) y[k * m + j] = 0;
        floats(run, i + k, y + k * m);
      }
    }
    for (int64_t h = 0; h < held->ne[1]; h++) {
      float f[4];
      wasm_v128_store(f, dot4(m, x + h * m, r));
      for (int64_t k = 0; k < w; k++) ((float *)((char *)dst->data + (by_row ? i + k : h) * dst->nb[1]))[by_row ? h : i + k] = f[k];
    }
  }
  return true;
}

static bool is_float(const struct ggml_tensor *t) {
  return t->type == GGML_TYPE_F32 || t->type == GGML_TYPE_F16;
}

bool subbot_mul_mat(const struct ggml_compute_params *params, struct ggml_tensor *dst) {
  const struct ggml_tensor *a = dst->src[0], *b = dst->src[1];
  if (a->ne[2] != 1 || a->ne[3] != 1 || b->ne[2] != 1 || b->ne[3] != 1) return false;
  if (dst->type != GGML_TYPE_F32 || dst->nb[0] != sizeof(float)) return false;
  if (a->nb[0] != ggml_type_size(a->type) || b->nb[0] != ggml_type_size(b->type)) return false;
  if (a->type == GGML_TYPE_Q8_0 && b->type == GGML_TYPE_F32) return mul_q8(params, a, b, dst);
  if (is_float(a) && is_float(b)) return mul_float(params, a, b, dst);
  return false;
}
