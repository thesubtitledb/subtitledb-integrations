// Where somebody speaks: Silero's voice detector on one WASM SIMD thread.
//
// whisper.cpp has it as a graph of some sixty steps for every 32 ms of sound. Here the
// network is written out, its spectrum is a Fourier transform instead of a matrix, and the
// weights are laid out once, as the file is read: 32 outputs side by side, so that every
// product is one input against a run of weights and none ends in a sum across a vector.
#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>

#include "simd.h"

#define PIECE 512 // samples it answers for at a time
#define FRAME 256 // samples in a spectrum
#define HOP 128   // from one spectrum to the next, four to a piece
#define BINS (FRAME / 2 + 1)
#define SIDE 32   // outputs side by side
#define CELLS 128 // what it remembers of what came before

// Four convolutions over three positions, the gates' weights for what comes in and for what
// is remembered, and the answer's.
static float g_w0[3 * BINS * 128], g_b0[128], g_w1[3 * 128 * 64], g_b1[64], g_w2[3 * 64 * 64], g_b2[64];
static float g_w3[3 * 64 * 128], g_b3[128], g_wx[128 * 4 * CELLS], g_wh[CELLS * 4 * CELLS], g_b[4 * CELLS], g_last[CELLS], g_bias[1];
static const struct {
  const char *name;
  float *at;
  int taps, in, out;
} PARTS[] = {
    {"_model.encoder.0.reparam_conv.weight", g_w0, 3, BINS, 128}, {"_model.encoder.0.reparam_conv.bias", g_b0, 1, 1, 128},
    {"_model.encoder.1.reparam_conv.weight", g_w1, 3, 128, 64},   {"_model.encoder.1.reparam_conv.bias", g_b1, 1, 1, 64},
    {"_model.encoder.2.reparam_conv.weight", g_w2, 3, 64, 64},    {"_model.encoder.2.reparam_conv.bias", g_b2, 1, 1, 64},
    {"_model.encoder.3.reparam_conv.weight", g_w3, 3, 64, 128},   {"_model.encoder.3.reparam_conv.bias", g_b3, 1, 1, 128},
    {"_model.decoder.rnn.weight_ih", g_wx, 1, 128, 4 * CELLS},    {"_model.decoder.rnn.weight_hh", g_wh, 1, CELLS, 4 * CELLS},
    {"_model.decoder.rnn.bias_ih", g_b, 1, 1, 4 * CELLS},         {"_model.decoder.rnn.bias_hh", g_b, 1, 1, 4 * CELLS},
    {"_model.decoder.decoder.2.weight", g_last, 1, 1, CELLS},     {"_model.decoder.decoder.2.bias", g_bias, 1, 1, 1},
};
#define N_PARTS (int)(sizeof PARTS / sizeof *PARTS)

static float g_cos[FRAME], g_sin[FRAME], g_window[FRAME];

// The file whisper.cpp's converter makes. False when it is another one or not all there.
bool subbot_vad_load(const uint8_t *file, size_t size) {
  const uint8_t *p = file, *end = file + size;
  int32_t head[2], n[3 + 4], found = 0;
  if (size < 8) return false;
  memcpy(head, p, sizeof head);
  if (head[0] != 0x67676d6c || head[1] < 0 || head[1] > 64) return false;
  p += 8 + head[1] + 4 * 22; // its name, version and sizes
  for (int i = 0; i < N_PARTS; i++) memset(PARTS[i].at, 0, (size_t)PARTS[i].taps * PARTS[i].in * PARTS[i].out * sizeof(float));
  while (p < end) { // dimensions, length of the name, type; the sizes, the name, the values
    if (end - p < 12) return false;
    memcpy(n, p, 12), p += 12;
    if (n[0] < 0 || n[0] > 4 || n[1] < 0 || n[2] < 0 || n[2] > 1 || end - p < 4 * n[0] + n[1]) return false;
    int64_t count = 1;
    for (int i = 0; i < n[0]; i++, p += 4) memcpy(n + 3, p, 4), count *= n[3];
    const char *name = (const char *)p;
    p += n[1];
    if (count < 0 || end - p < count * (n[2] ? 2 : 4)) return false;
    for (int i = 0; i < N_PARTS; i++) {
      const int taps = PARTS[i].taps, in = PARTS[i].in, out = PARTS[i].out;
      if (strlen(PARTS[i].name) != (size_t)n[1] || memcmp(PARTS[i].name, name, n[1])) continue;
      if (count != (int64_t)taps * in * out) return false;
      for (int64_t j = 0; j < count; j++) {
        uint16_t h;
        float f;
        if (n[2]) memcpy(&h, p + 2 * j, 2), f = half(h);
        else memcpy(&f, p + 4 * j, 4);
        const int64_t o = j / (taps * in), k = j / taps % in + j % taps * in;
        PARTS[i].at[o / SIDE * SIDE * taps * in + k * (out < SIDE ? out : SIDE) + o % SIDE] += f;
      }
      found++;
    }
    p += count * (n[2] ? 2 : 4);
  }
  for (int i = 0; i < FRAME; i++) {
    g_cos[i] = cosf(6.283185307f * i / FRAME), g_sin[i] = sinf(6.283185307f * i / FRAME);
    g_window[i] = 0.5f - 0.5f * g_cos[i];
  }
  return found == N_PARTS;
}

// The spectrum of `n` values, `step` apart in `x`, of four frames at a time: up to the
// middle, the real and the imaginary part of each. What `out` has room for behind it is used.
static void fft(const v128_t *x, int n, int step, v128_t *out) {
  if (n == 1) {
    out[0] = *x, out[1] = wasm_f32x4_const_splat(0);
    return;
  }
  v128_t *a = out + n + 2, *b = a + n / 2 + 2;
  fft(x, n / 2, 2 * step, a);
  fft(x + step, n / 2, 2 * step, b);
  for (int k = 0; k <= n / 4; k++) {
    const v128_t c = wasm_f32x4_splat(g_cos[k * step]), s = wasm_f32x4_splat(g_sin[k * step]);
    const v128_t re = wasm_f32x4_add(wasm_f32x4_mul(b[2 * k], c), wasm_f32x4_mul(b[2 * k + 1], s));
    const v128_t im = wasm_f32x4_sub(wasm_f32x4_mul(b[2 * k + 1], c), wasm_f32x4_mul(b[2 * k], s));
    out[n - 2 * k] = wasm_f32x4_sub(a[2 * k], re), out[n - 2 * k + 1] = wasm_f32x4_sub(im, a[2 * k + 1]);
    out[2 * k] = wasm_f32x4_add(a[2 * k], re), out[2 * k + 1] = wasm_f32x4_add(a[2 * k + 1], im);
  }
}

// All `out` sums over the inputs `from` to `to` of `in`, each started from its value in `b`.
static __attribute__((noinline)) void sums(const float *w, const float *b, int in, int out, const float *x, int from, int to, float *y) {
  for (int r = 0; r < out; r += SIDE, w += in * SIDE) {
    v128_t s[SIDE / 4];
    for (int k = 0; k < SIDE / 4; k++) s[k] = wasm_v128_load(b + r + 4 * k);
    for (int i = from; i < to; i++) {
      const v128_t v = wasm_v128_load32_splat(x + i);
      for (int k = 0; k < SIDE / 4; k++) s[k] = FMA(wasm_v128_load(w + i * SIDE + 4 * k), v, s[k]);
    }
    for (int k = 0; k < SIDE / 4; k++) wasm_v128_store(y + r + 4 * k, s[k]);
  }
}

// `x` has `n` positions of `in` values; every `stride`th is looked at with its two neighbours.
static void conv(const float *w, const float *b, int in, int out, const float *x, int n, int stride, float *y) {
  for (int i = 0; i < n; i += stride, y += out) {
    sums(w, b, 3 * in, out, x + (i - 1) * in, i ? 0 : in, i + 1 < n ? 3 * in : 2 * in, y);
    for (int k = 0; k < out; k += 4) wasm_v128_store(y + k, wasm_f32x4_pmax(wasm_v128_load(y + k), wasm_f32x4_const_splat(0)));
  }
}

static float sigmoid(float x) { return 1 / (1 + expf(-x)); }

// How likely it is that somebody speaks, for each piece of `n` samples. The last one is
// made up with silence.
void subbot_vad(const float *pcm, int n, float *likely) {
  float h[CELLS] = {0}, c[CELLS] = {0};
  for (int at = 0; at < n; at += PIECE, likely++) {
    float x[PIECE + HOP] = {0}, y[4 * BINS], z[4 * 128], g[4 * CELLS];
    v128_t in[FRAME], out[4 * FRAME];
    memcpy(x + HOP / 2, pcm + at, (n - at < PIECE ? n - at : PIECE) * sizeof(float));
    for (int i = 0; i < HOP / 2; i++) x[i] = x[HOP - i], x[HOP + PIECE - 1 - i] = x[PIECE - 1 + i];
    for (int i = 0; i < FRAME; i++)
      in[i] = wasm_f32x4_mul(wasm_f32x4_splat(g_window[i]), wasm_f32x4_make(x[i], x[i + HOP], x[i + 2 * HOP], x[i + 3 * HOP]));
    fft(in, FRAME, 1, out);
    for (int k = 0; k < BINS; k++) {
      float f[4];
      wasm_v128_store(f, wasm_f32x4_sqrt(wasm_f32x4_add(wasm_f32x4_mul(out[2 * k], out[2 * k]), wasm_f32x4_mul(out[2 * k + 1], out[2 * k + 1]))));
      for (int i = 0; i < 4; i++) y[i * BINS + k] = f[i];
    }
    conv(g_w0, g_b0, BINS, 128, y, 4, 1, z);
    conv(g_w1, g_b1, 128, 64, z, 4, 2, y);
    conv(g_w2, g_b2, 64, 64, y, 2, 2, z);
    conv(g_w3, g_b3, 64, 128, z, 1, 1, y);
    sums(g_wx, g_b, 128, 4 * CELLS, y, 0, 128, g);
    sums(g_wh, g, CELLS, 4 * CELLS, h, 0, CELLS, g);
    float sum = *g_bias;
    for (int k = 0; k < CELLS; k++) { // let in, kept, new, let out
      c[k] = sigmoid(g[CELLS + k]) * c[k] + sigmoid(g[k]) * tanhf(g[2 * CELLS + k]);
      h[k] = sigmoid(g[3 * CELLS + k]) * tanhf(c[k]);
      if (h[k] > 0) sum += g_last[k] * h[k];
    }
    *likely = sigmoid(sum);
  }
}
