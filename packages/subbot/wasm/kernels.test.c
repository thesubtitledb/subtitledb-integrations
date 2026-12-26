// kernels.c and vad.c against the same sums worked out one element at a time, over the
// shapes that take their different paths. build.sh runs this under node before it links.
#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ggml.h"
#include "ggml-cpu-impl.h"

bool subbot_mul_mat(const struct ggml_compute_params *params, struct ggml_tensor *dst);
bool subbot_get_rows(const struct ggml_compute_params *params, struct ggml_tensor *dst);
bool subbot_attention(const struct ggml_compute_params *params, struct ggml_tensor *dst);
void subbot_pack(struct ggml_tensor *t);
void subbot_words(const struct ggml_tensor *words, const int *gap);
void subbot_keep_cross(struct ggml_tensor *k, struct ggml_tensor *v, int64_t layers, int64_t heads, int64_t state, int64_t m);
bool subbot_gelu(const struct ggml_compute_params *params, struct ggml_tensor *dst);
void subbot_conv(struct ggml_tensor *dst, int ith, int nth, void *user);
int subbot_top(const float *x, int n);
void subbot_logprobs(const float *x, int n, float *out);
void subbot_probs(const float *x, int n, float *out);
bool subbot_vad_load(const uint8_t *file, size_t size);
void subbot_vad(const float *pcm, int n, float *likely);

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

// Steps an activation has either way.
#if defined(__wasm_relaxed_simd__) || defined(BYTES)
#define STEPS 127
#else
#define STEPS 16383
#endif

static int g_bad = 0, g_ran = 0;

static void check(int64_t n, int64_t rows, int64_t cols, size_t pad, int threads) {
  struct ggml_tensor a = tensor(GGML_TYPE_Q8_0, n, rows, 0), b = tensor(GGML_TYPE_F32, n, cols, pad);
  // A block of zeros has no scale to divide by.
  if (n >= 64) memset(b.data, 0, 32 * sizeof(float));
  struct ggml_tensor d = tensor(GGML_TYPE_F32, rows, cols, pad);
  struct ggml_tensor ref = tensor(GGML_TYPE_F32, rows, cols, pad);
  memcpy(ref.data, d.data, d.nb[2]);
  struct ggml_tensor laid = a;
  laid.data = malloc(a.nb[2] + 64);
  memcpy(laid.data, a.data, a.nb[2]);
  subbot_pack(&laid);
  d.src[0] = &laid, d.src[1] = &b;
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
    for (int64_t k = 0; k < n / 32; k++) {
      double m = 0;
      for (int i = 0; i < 32; i++) m = fmax(m, fabs(at(&b, c, k * 32 + i)));
      scale[k] = m / STEPS;
    }
    for (int64_t r = 0; r < rows; r++) {
      double sum = 0, size = 0;
      for (int64_t i = 0; i < n; i++) {
        double y = at(&b, c, i);
        // The activations are integers too, but for the rows left over.
        if (r < rows / 8 * 8) y = scale[i / 32] > 0 ? nearbyint(y / scale[i / 32]) * scale[i / 32] : 0;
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
  if (!(worst < 2e-4)) g_bad++, printf("wrong: %d long, %d rows, %d columns, %d threads, off by %g\n", (int)n, (int)rows, (int)cols, threads, worst);
  struct ggml_compute_params p;
  memset(&p, 0, sizeof p);
  // The rows of a laid out matrix, looked up.
  struct ggml_tensor i = tensor(GGML_TYPE_F32, rows, 1, 0), o = tensor(GGML_TYPE_F32, n, rows, 0);
  for (int64_t r = 0; r < rows; r++) ((int32_t *)i.data)[r] = (int32_t)(rows - 1 - r);
  o.src[0] = &laid, o.src[1] = &i;
  bool same = subbot_get_rows(&p, &o);
  for (int64_t r = 0; r < rows; r++)
    for (int64_t k = 0; k < n; k++) same = same && fabs(at(&o, r, k) - at(&a, rows - 1 - r, k)) < 1e-6;
  if (!same) g_bad++, printf("wrong rows: %d long, %d rows\n", (int)n, (int)rows);
  free(i.data), free(o.data);
  // One column, with rows of the matrix not there yet.
  const int gap[] = {(int)(rows / 3 / 8 * 8), (int)(rows / 8 * 8)};
  float *was = malloc(rows * 4);
  memcpy(was, d.data, rows * 4);
  memset(d.data, 0, rows * 4);
  b.ne[1] = d.ne[1] = 1;
  subbot_words(&laid, gap);
  same = subbot_mul_mat(&p, &d);
  subbot_words(NULL, NULL);
  for (int64_t r = 0; r < rows; r++) same = same && (r >= gap[0] && r < gap[1] ? ((float *)d.data)[r] == 0 : fabs(((float *)d.data)[r] - was[r]) < 1e-3 * fabs(was[r]) + 1e-2);
  if (!same) g_bad++, printf("wrong with rows left out: %d long, %d rows\n", (int)n, (int)rows);
  free(was);
  free(a.data), free(b.data), free(d.data), free(ref.data), free(laid.data);
}

// Attention of `n` queries over `m` positions, against the same in doubles.
static void attention(int64_t d, int64_t heads, int64_t n, int64_t m, bool kept) {
  struct ggml_tensor q = tensor(GGML_TYPE_F32, d, n * heads, 0), k = tensor(GGML_TYPE_F32, d, m * heads, 0), v = tensor(GGML_TYPE_F32, d, m * heads, 0);
  struct ggml_tensor o = tensor(GGML_TYPE_F32, d, heads * n, 0);
  // Queries go head by head; keys and values lie position by position, as whisper keeps them.
  q.ne[1] = n, q.ne[2] = heads, q.nb[2] = q.nb[1] * n;
  k.ne[1] = v.ne[1] = m, k.ne[2] = v.ne[2] = heads, k.nb[2] = v.nb[2] = d * 4, k.nb[1] = v.nb[1] = d * heads * 4;
  o.ne[1] = heads, o.ne[2] = n, o.nb[2] = o.nb[1] * heads;
  const float scale = 0.125f; // what whisper has for heads of 64
  memcpy(o.op_params, &scale, sizeof scale);
  double *want = malloc(d * heads * n * sizeof(double)), *p = malloc(m * sizeof(double)), most = 0;
  for (int64_t h = 0; h < heads; h++)
    for (int64_t c = 0; c < n; c++) {
      double top = -INFINITY, sum = 0;
      for (int64_t i = 0; i < m; i++) {
        p[i] = 0;
        for (int64_t j = 0; j < d; j++) p[i] += (double)((float *)q.data)[(h * n + c) * d + j] * ((float *)k.data)[(i * heads + h) * d + j] * scale;
        top = fmax(top, p[i]);
      }
      for (int64_t i = 0; i < m; i++) sum += p[i] = exp(p[i] - top);
      for (int64_t j = 0; j < d; j++) {
        double s = 0;
        for (int64_t i = 0; i < m; i++) s += p[i] / sum * ((float *)v.data)[(i * heads + h) * d + j];
        want[(c * heads + h) * d + j] = s;
      }
    }
  for (int64_t i = 0; i < d * heads * m; i++) most = fmax(most, fabs(((float *)v.data)[i]));
  struct ggml_tensor whole = k;
  if (kept) subbot_keep_cross(&whole, &v, 1, heads, d * heads, m);
  k.view_src = &whole;
  struct ggml_compute_params par;
  memset(&par, 0, sizeof par);
  par.nth = 1;
  o.src[0] = &q, o.src[1] = &k, o.src[2] = &v;
  const bool took = subbot_attention(&par, &o);
  double worst = took ? 0 : INFINITY;
  for (int64_t i = 0; i < d * heads * n && took; i++) worst = fmax(worst, fabs(((float *)o.data)[i] - want[i]) / most);
  g_ran++;
  if (!(worst < 0.05)) g_bad++, printf("wrong: attention %d long, %d heads, %d queries, %d positions%s, off by %g\n", (int)d, (int)heads, (int)n, (int)m, kept ? ", kept" : "", worst);
  free(q.data), free(k.data), free(v.data), free(o.data), free(want), free(p);
}

static double gelu(double x) { return 0.5 * x * (1 + tanh(0.7978845608 * x * (1 + 0.044715 * x * x))); }

// Two convolutions over `n` positions of `in` channels, against the same in doubles.
static void convolutions(enum ggml_type type, int64_t in, int64_t out, int64_t n) {
  struct ggml_tensor x = tensor(GGML_TYPE_F32, n, in, 0), w[2], b[2], d = tensor(GGML_TYPE_F32, out, n / 2, 0);
  double *from = malloc(n * in * sizeof(double)), most = 0, worst = 0;
  for (int64_t c = 0; c < in; c++)
    for (int64_t i = 0; i < n; i++) from[i * in + c] = at(&x, c, i);
  d.src[0] = &x;
  for (int l = 0; l < 2; l++) {
    const int64_t ch = l ? out : in, len = l ? n / 2 : n;
    w[l] = tensor(type, 3 * ch, out, 0), b[l] = tensor(GGML_TYPE_F32, out, 1, 0);
    double *to = malloc(len * out * sizeof(double));
    for (int64_t i = 0; i < len; i++)
      for (int64_t r = 0; r < out; r++) {
        double sum = at(&b[l], 0, r);
        for (int k = 0; k < 3; k++) {
          const int64_t p = i * (l + 1) + k - 1;
          for (int64_t c = 0; c < ch && p >= 0 && p < n; c++) sum += from[p * ch + c] * at(&w[l], r, c * 3 + k);
        }
        to[i * out + r] = gelu(sum);
      }
    free(from), from = to;
    w[l].ne[0] = 3, w[l].ne[1] = ch, w[l].ne[2] = out, w[l].nb[2] = w[l].nb[1];
    subbot_pack(&w[l]);
    d.src[1 + 2 * l] = &w[l], d.src[2 + 2 * l] = &b[l];
  }
  subbot_conv(&d, 0, 1, NULL);
  for (int64_t i = 0; i < n / 2 * out; i++) most = fmax(most, fabs(from[i])), worst = fmax(worst, fabs(((float *)d.data)[i] - from[i]));
  g_ran++;
  if (!(worst < 0.01 * most)) g_bad++, printf("wrong: convolutions %d in, %d out, %d positions, off by %g of %g\n", (int)in, (int)out, (int)n, worst, most);
  free(from), free(x.data), free(d.data);
  for (int l = 0; l < 2; l++) free(w[l].data), free(b[l].data);
}

// The curves, over a length that ends in the middle of a vector.
static void curves(int n) {
  struct ggml_tensor x = tensor(GGML_TYPE_F32, n + 3, 1, 0), y = tensor(GGML_TYPE_F32, n + 3, 1, 0);
  float *in = x.data, *out = y.data;
  int top = 0;
  bool ok = true;
  for (int i = 0; i < n; i++) in[i] = i % 5 == 3 ? -INFINITY : in[i] * 6;
  for (int i = 0; i < n; i++) top = in[i] > in[top] ? i : top;
  ok = ok && subbot_top(in, n) == top;
  double sum = 0;
  for (int i = 0; i < n; i++) sum += exp(in[i]);
  subbot_logprobs(in, n, out);
  for (int i = 0; i < n; i++) ok = ok && (in[i] == -INFINITY ? out[i] == -INFINITY : fabs(out[i] - (in[i] - log(sum))) < 3e-4);
  subbot_probs(out, n, out);
  for (int i = 0; i < n; i++) ok = ok && fabs(out[i] - exp(in[i]) / sum) < 3e-4;
  struct ggml_compute_params p;
  memset(&p, 0, sizeof p);
  x.ne[0] = y.ne[0] = n & ~3, x.nb[1] = y.nb[1] = x.ne[0] * 4, y.src[0] = &x;
  for (int i = 0; i < n; i++) in[i] = rnd() * 12;
  ok = subbot_gelu(&p, &y) && ok;
  for (int i = 0; i < x.ne[0]; i++) ok = ok && fabs(out[i] - gelu(in[i])) < 1e-3;
  g_ran++;
  if (!ok) g_bad++, printf("wrong curves: %d long\n", n);
  free(x.data), free(y.data);
}

#define PI 3.141592653589793
static double sigmoid(double x) { return 1 / (1 + exp(-x)); }

// The voice detector on noise, with made-up weights, against the same in doubles.
static void voice(int n) {
  static const struct {
    const char *name;
    int taps, in, out;
  } parts[] = {{"_model.stft.forward_basis_buffer", 256, 1, 258},
               {"_model.encoder.0.reparam_conv.weight", 3, 129, 128}, {"_model.encoder.0.reparam_conv.bias", 1, 1, 128},
               {"_model.encoder.1.reparam_conv.weight", 3, 128, 64}, {"_model.encoder.1.reparam_conv.bias", 1, 1, 64},
               {"_model.encoder.2.reparam_conv.weight", 3, 64, 64}, {"_model.encoder.2.reparam_conv.bias", 1, 1, 64},
               {"_model.encoder.3.reparam_conv.weight", 3, 64, 128}, {"_model.encoder.3.reparam_conv.bias", 1, 1, 128},
               {"_model.decoder.rnn.weight_ih", 1, 128, 512}, {"_model.decoder.rnn.weight_hh", 1, 128, 512},
               {"_model.decoder.rnn.bias_ih", 1, 1, 512}, {"_model.decoder.rnn.bias_hh", 1, 1, 512},
               {"_model.decoder.decoder.2.weight", 1, 1, 128}, {"_model.decoder.decoder.2.bias", 1, 1, 1}};
  uint8_t *file = calloc(2, 1 << 20), *p = file + 8 + 88;
  const float *w[15];
  *(uint32_t *)file = 0x67676d6c;
  for (int i = 0; i < 15; i++) {
    const int count = parts[i].taps * parts[i].in * parts[i].out, head[] = {1, (int)strlen(parts[i].name), 0, count};
    memcpy(p, head, 16), memcpy(p + 16, parts[i].name, head[1]), p += 16 + head[1];
    float *v = malloc(count * 4);
    for (int j = 0; j < count; j++) v[j] = rnd() * (i % 2 ? 0.1f : 0.3f);
    memcpy(p, v, count * 4), p += count * 4, w[i] = v;
  }
  float *pcm = malloc(n * 4), likely[8];
  for (int i = 0; i < n; i++) pcm[i] = rnd() * 0.3f;
  bool ok = !subbot_vad_load(file, p - file - 4) && !subbot_vad_load(file, 100) && subbot_vad_load(file, p - file);
  subbot_vad(pcm, n, likely);
  double h[128] = {0}, c[128] = {0};
  for (int at = 0; at < n; at += 512) {
    double x[640], *from = calloc(4 * 129, 8);
    for (int i = 0; i < 640; i++) {
      const int k = i < 64 ? 64 - i : i < 576 ? i - 64 : 1086 - i;
      x[i] = at + k < n ? pcm[at + k] : 0;
    }
    for (int f = 0; f < 4; f++)
      for (int k = 0; k < 129; k++) {
        double re = 0, im = 0;
        for (int i = 0; i < 256; i++) {
          const double v = x[f * 128 + i] * (0.5 - 0.5 * cos(PI * i / 128));
          re += v * cos(PI * i * k / 128), im += v * sin(PI * i * k / 128);
        }
        from[f * 129 + k] = sqrt(re * re + im * im);
      }
    for (int l = 0, len = 4; l < 4; l++) {
      const int in = parts[1 + 2 * l].in, out = parts[1 + 2 * l].out, stride = l == 1 || l == 2 ? 2 : 1;
      double *to = calloc(4 * 128, 8);
      for (int i = 0; i < len; i += stride)
        for (int r = 0; r < out; r++) {
          double sum = w[2 + 2 * l][r];
          for (int k = 0; k < 3; k++)
            for (int j = 0; j < in && i + k > 0 && i + k <= len; j++) sum += from[(i + k - 1) * in + j] * w[1 + 2 * l][(r * in + j) * 3 + k];
          to[i / stride * out + r] = fmax(sum, 0);
        }
      free(from), from = to, len = len / stride;
    }
    double g[512], sum = *w[14];
    for (int r = 0; r < 512; r++) {
      g[r] = w[11][r] + w[12][r];
      for (int j = 0; j < 128; j++) g[r] += w[9][r * 128 + j] * from[j] + w[10][r * 128 + j] * h[j];
    }
    for (int k = 0; k < 128; k++) {
      c[k] = sigmoid(g[128 + k]) * c[k] + sigmoid(g[k]) * tanh(g[256 + k]);
      h[k] = sigmoid(g[384 + k]) * tanh(c[k]);
      sum += w[13][k] * fmax(h[k], 0);
    }
    ok = ok && fabs(likely[at / 512] - sigmoid(sum)) < 1e-4;
    free(from);
  }
  g_ran++;
  if (!ok) g_bad++, printf("wrong: the voice detector, %d samples\n", n);
  for (int i = 0; i < 15; i++) free((void *)w[i]);
  free(file), free(pcm);
}

int main(void) {
  static const int64_t rows[] = {1, 2, 3, 4, 5, 7, 8, 9, 15, 16, 31, 32, 33, 64, 70}, cols[] = {1, 2, 3, 4, 5, 7, 8, 9, 11, 12, 13, 16, 20, 25};
  for (size_t r = 0; r < sizeof rows / sizeof *rows; r++)
    for (size_t c = 0; c < sizeof cols / sizeof *cols; c++) {
      for (int t = 1; t <= 3; t += 2) {
        check(32, rows[r], cols[c], 0, t);
        check(384, rows[r], cols[c], 32, t);
      }
    }
  static const int64_t many[] = {4, 7, 8, 11, 12, 21, 40}, few[] = {1, 3, 5}, long_[] = {32, 33, 40, 63, 64, 101, 130};
  for (size_t m = 0; m < sizeof long_ / sizeof *long_; m++) {
    for (size_t n = 0; n < sizeof many / sizeof *many; n++) attention(64, 3, many[n], long_[m], false), attention(32, 2, many[n], long_[m], true);
    for (size_t n = 0; n < sizeof few / sizeof *few; n++) attention(64, 3, few[n], long_[m], true);
  }
  convolutions(GGML_TYPE_F16, 80, 384, 38), convolutions(GGML_TYPE_F16, 80, 64, 6), convolutions(GGML_TYPE_F16, 128, 32, 20);
  convolutions(GGML_TYPE_F32, 80, 384, 38);
  curves(40), curves(41), curves(43), curves(1601);
  voice(512), voice(1300);
  printf("kernels: %d products, %d wrong\n", g_ran, g_bad);
  return g_bad ? 1 : 0;
}
