// parakeet.c against the same network worked out one value at a time, with made-up weights
// and two layers, over windows that take its different paths. build.sh runs this under node.
#define LAYERS 2
#include "parakeet.c"

#include <stdio.h>

// The weights here are whole floats, which it does not ask ggml about.
size_t ggml_row_size(enum ggml_type type, int64_t n) { return type == GGML_TYPE_F32 ? n * 4 : 0; }
const struct ggml_type_traits *ggml_get_type_traits(enum ggml_type type) { (void)type; return NULL; }

static uint32_t g_seed = 1;
static float rnd(void) {
  g_seed = g_seed * 1664525u + 1013904223u;
  return (float)(g_seed >> 8) / 8388608.0f - 1.0f;
}
static int g_bad = 0, g_ran = 0;
static void check(bool ok, const char *what, int n, double off) {
  g_ran++;
  if (!ok) g_bad++, printf("wrong: %s, %d, off by %g\n", what, n, off);
}

typedef struct {
  const float *w, *b;
  int in, out;
} part;
static const float *give(const char *name, int count, float by, float from) {
  float *v = malloc(count * sizeof(float));
  for (int i = 0; i < count; i++) v[i] = rnd() * by + from;
  check(subbot_english_tensor(name, GGML_TYPE_F32, count, v), name, count, 0);
  return v;
}
// `out` rows of `in` values, and what is added.
static part both(const char *start, const char *name, int in, int out, float by, float from) {
  char full[80];
  part p = {.in = in, .out = out};
  snprintf(full, sizeof full, "%s%s.weight", start, name), p.w = give(full, in * out, by, from);
  snprintf(full, sizeof full, "%s%s.bias", start, name), p.b = give(full, out == 1 ? in : out, 0.1f, 0);
  return p;
}

static double *room(size_t n) { return calloc(n, sizeof(double)); }
static double sigma(double x) { return 1 / (1 + exp(-x)); }
static double *product(part m, const double *x, int cols) {
  double *y = room((size_t)cols * m.out);
  for (int c = 0; c < cols; c++)
    for (int r = 0; r < m.out; r++) {
      double sum = m.b ? m.b[r] : 0;
      for (int i = 0; i < m.in; i++) sum += (double)m.w[r * m.in + i] * x[c * m.in + i];
      y[c * m.out + r] = sum;
    }
  return y;
}
static double *levelled(part n, const double *x, int cols) {
  double *y = room((size_t)cols * WIDTH);
  for (int c = 0; c < cols; c++, x += WIDTH) {
    double mean = 0, sq = 0;
    for (int i = 0; i < WIDTH; i++) mean += x[i] / WIDTH;
    for (int i = 0; i < WIDTH; i++) sq += (x[i] - mean) * (x[i] - mean) / WIDTH;
    for (int i = 0; i < WIDTH; i++) y[c * WIDTH + i] = (x[i] - mean) / sqrt(sq + 1e-5) * n.w[i] + n.b[i];
  }
  return y;
}
static void plus(double *x, double *y, size_t n, double by) {
  for (size_t i = 0; i < n; i++) x[i] += by * y[i];
  free(y);
}

static struct { part n1, up1, down1, na, q, k, v, o, pos, nc, wide, near, bn, thin, n2, up2, down2, no; const float *u, *uv, *mean, *var; } L[LAYERS];
static part g_p0, g_p2, g_p3, g_p5, g_p6, g_po, g_lx, g_lh, g_je, g_jp, g_jo;
static const float *g_words;

static void weigh(void) {
  for (int l = 0; l < LAYERS; l++) {
    char at[24], name[64];
    snprintf(at, sizeof at, "enc.blocks.%d.", l);
#define ONE(name_) (snprintf(name, sizeof name, "%s%s", at, name_), name)
    L[l].n1 = both(at, "norm_ff1", WIDTH, 1, 0.3f, 1), L[l].na = both(at, "norm_attn", WIDTH, 1, 0.3f, 1), L[l].nc = both(at, "norm_conv", WIDTH, 1, 0.3f, 1);
    L[l].n2 = both(at, "norm_ff2", WIDTH, 1, 0.3f, 1), L[l].no = both(at, "norm_out", WIDTH, 1, 0.3f, 1), L[l].bn = both(at, "conv.bn", WIDTH, 1, 0.3f, 1);
    L[l].up1 = both(at, "ff1.linear1", WIDTH, INNER, 0.08f, 0), L[l].down1 = both(at, "ff1.linear2", INNER, WIDTH, 0.08f, 0);
    L[l].up2 = both(at, "ff2.linear1", WIDTH, INNER, 0.08f, 0), L[l].down2 = both(at, "ff2.linear2", INNER, WIDTH, 0.08f, 0);
    L[l].q = both(at, "attn.linear_q", WIDTH, WIDTH, 0.12f, 0), L[l].k = both(at, "attn.linear_k", WIDTH, WIDTH, 0.12f, 0);
    L[l].v = both(at, "attn.linear_v", WIDTH, WIDTH, 0.12f, 0), L[l].o = both(at, "attn.linear_out", WIDTH, WIDTH, 0.12f, 0);
    L[l].pos = (part){give(ONE("attn.linear_pos.weight"), WIDTH * WIDTH, 0.12f, 0), NULL, WIDTH, WIDTH};
    L[l].u = give(ONE("attn.pos_bias_u"), WIDTH, 0.5f, 0), L[l].uv = give(ONE("attn.pos_bias_v"), WIDTH, 0.5f, 0);
    L[l].wide = both(at, "conv.pointwise1", WIDTH, 2 * WIDTH, 0.12f, 0), L[l].thin = both(at, "conv.pointwise2", WIDTH, WIDTH, 0.12f, 0);
    L[l].near = both(at, "conv.depthwise", NEAR, WIDTH, 0.5f, 0);
    L[l].mean = give(ONE("conv.bn.running_mean"), WIDTH, 0.3f, 0), L[l].var = give(ONE("conv.bn.running_var"), WIDTH, 0.5f, 1);
  }
  check(!subbot_english_ready(), "some of it is taken for all", 0, 0);
  g_p0 = both("enc.pre_encode.", "conv.0", 9, CHANNELS, 0.4f, 0), g_p2 = both("enc.pre_encode.", "conv.2", 9, CHANNELS, 0.4f, 0), g_p5 = both("enc.pre_encode.", "conv.5", 9, CHANNELS, 0.4f, 0);
  g_p3 = both("enc.pre_encode.", "conv.3", CHANNELS, CHANNELS, 0.15f, 0), g_p6 = both("enc.pre_encode.", "conv.6", CHANNELS, CHANNELS, 0.15f, 0);
  g_po = both("enc.pre_encode.", "out", 2560, WIDTH, 0.05f, 0);
  g_words = give("pred.embed.weight", HIDDEN * TOKENS, 1, 0);
  g_lx = (part){give("pred.lstm.0.Wx", HIDDEN * 4 * HIDDEN, 0.1f, 0), NULL, HIDDEN, 4 * HIDDEN};
  g_lh = (part){give("pred.lstm.0.Wh", HIDDEN * 4 * HIDDEN, 0.1f, 0), give("pred.lstm.0.bias", 4 * HIDDEN, 0.1f, 0), HIDDEN, 4 * HIDDEN};
  g_je = both("joint.", "enc", WIDTH, HIDDEN, 0.1f, 0), g_jp = both("joint.", "pred", HIDDEN, HIDDEN, 0.1f, 0), g_jo = both("joint.", "out", HIDDEN, TOKENS + LENGTHS, 0.1f, 0);
  check(!subbot_english_tensor("joint.other.weight", GGML_TYPE_F32, 4, g_words) && !subbot_english_tensor("joint.enc.bias", GGML_TYPE_F32, 4, g_words), "a tensor it has not", 0, 0);
  check(subbot_english_ready(), "all of it is taken for some", 0, 0);
}

// The spectrogram, `frames` rows of BANDS, one term of each sum at a time.
static double *heard(const float *pcm, int n, int frames) {
  double *mel = room(frames * BANDS), turn_[2][FRAME];
  for (int i = 0; i < FRAME; i++) turn_[0][i] = cos(TURN * i / FRAME), turn_[1][i] = sin(TURN * i / FRAME);
  for (int t = 0; t < frames; t++) {
    double x[FRAME], power[BINS];
    for (int i = 0; i < FRAME; i++) {
      const int at = t * HOP + i - FRAME / 2, w = i - (FRAME - WINDOW) / 2;
      x[i] = at < 0 || at >= n || w < 0 || w >= WINDOW ? 0 : (pcm[at] - (at ? 0.97 * pcm[at - 1] : 0)) * (0.5 - 0.5 * cos(TURN * w / (WINDOW - 1)));
    }
    for (int k = 0; k < BINS; k++) {
      double re = 0, im = 0;
      for (int i = 0; i < FRAME; i++) re += x[i] * turn_[0][i * k % FRAME], im += x[i] * turn_[1][i * k % FRAME];
      power[k] = re * re + im * im;
    }
    for (int m = 0; m < BANDS; m++) {
      double sum = 0x1p-24;
      for (int k = 0; k < BINS; k++) sum += power[k] * g_band[m][k];
      mel[t * BANDS + m] = log(sum);
    }
  }
  for (int m = 0; m < BANDS; m++) {
    double mean = 0, sq = 0;
    for (int t = 0; t < frames; t++) mean += mel[t * BANDS + m] / frames;
    for (int t = 0; t < frames; t++) sq += pow(mel[t * BANDS + m] - mean, 2) / (frames - 1);
    for (int t = 0; t < frames; t++) mel[t * BANDS + m] = (mel[t * BANDS + m] - mean) / (sqrt(sq) + 1e-5);
  }
  return mel;
}

// A convolution over 3 by 3 of `rows` by `bands` places with `in` channels, 1 or all of them.
static double *halved(part w, double *x, int rows, int bands, int in) {
  double *y = room((size_t)(rows + 1) / 2 * (bands / 2) * CHANNELS);
  for (int t = 0; t < rows; t += 2)
    for (int f = 0; f < bands; f += 2)
      for (int c = 0; c < CHANNELS; c++) {
        double sum = w.b[c];
        for (int k = 0; k < 9; k++) {
          const int a = t + k / 3 - 1, b = f + k % 3 - 1;
          if (a >= 0 && a < rows && b >= 0 && b < bands) sum += w.w[c * 9 + k] * x[(a * bands + b) * in + c % in];
        }
        y[(t / 2 * (bands / 2) + f / 2) * CHANNELS + c] = sum;
      }
  free(x);
  return y;
}
static double *over(double *x, size_t n) {
  for (size_t i = 0; i < n; i++) x[i] = fmax(x[i], 0);
  return x;
}
static double *through(part m, double *x, int cols) {
  double *y = product(m, x, cols);
  free(x);
  return y;
}
static double *curved(double *x, size_t n) {
  for (size_t i = 0; i < n; i++) x[i] *= sigma(x[i]);
  return x;
}

static double *encoded(const float *pcm, int n, int cols) {
  const int frames = n / HOP, n1 = (frames + 1) / 2, n2 = (n1 + 1) / 2;
  double *x = over(halved(g_p0, heard(pcm, n, frames), frames, 80, 1), (size_t)n1 * 40 * CHANNELS);
  x = over(through(g_p3, halved(g_p2, x, n1, 40, CHANNELS), n2 * 20), (size_t)n2 * 20 * CHANNELS);
  x = over(through(g_p6, halved(g_p5, x, n2, 20, CHANNELS), cols * 10), (size_t)cols * 10 * CHANNELS);
  double *flat = room((size_t)cols * 2560);
  for (int t = 0; t < cols; t++)
    for (int c = 0; c < CHANNELS; c++)
      for (int f = 0; f < 10; f++) flat[t * 2560 + c * 10 + f] = x[(t * 10 + f) * CHANNELS + c];
  free(x), x = through(g_po, flat, cols);
  const size_t all = (size_t)cols * WIDTH;
  for (int l = 0; l < LAYERS; l++) {
    plus(x, through(L[l].down1, curved(through(L[l].up1, levelled(L[l].n1, x, cols), cols), (size_t)cols * INNER), cols), all, 0.5);
    double *y = levelled(L[l].na, x, cols), *q = product(L[l].q, y, cols), *k = product(L[l].k, y, cols), *v = through(L[l].v, y, cols), *o = room(all), *p = room(cols), *wave = room((size_t)2 * cols * WIDTH);
    for (int d = 0; d < 2 * cols; d++)
      for (int i = 0; i < WIDTH; i++) wave[d * WIDTH + i] = (i % 2 ? cos : sin)((d - cols) * exp(-log(10000) * (i / 2 * 2) / WIDTH));
    double *far = through(L[l].pos, wave, 2 * cols);
    for (int h = 0; h < WIDTH; h += HEAD)
      for (int c = 0; c < cols; c++) {
        double top = -1e30, sum = 0;
        for (int i = 0; i < cols; i++) {
          p[i] = 0;
          for (int j = h; j < h + HEAD; j++) p[i] += ((q[c * WIDTH + j] + L[l].u[j]) * k[i * WIDTH + j] + (q[c * WIDTH + j] + L[l].uv[j]) * far[(c - i + cols) * WIDTH + j]) / 8;
          top = fmax(top, p[i]);
        }
        for (int i = 0; i < cols; i++) sum += p[i] = exp(p[i] - top);
        for (int i = 0; i < cols; i++)
          for (int j = h; j < h + HEAD; j++) o[c * WIDTH + j] += p[i] / sum * v[i * WIDTH + j];
      }
    free(q), free(k), free(v), free(p), free(far);
    plus(x, through(L[l].o, o, cols), all, 1);
    double *z = through(L[l].wide, levelled(L[l].nc, x, cols), cols), *near = room(all);
    for (int c = 0; c < cols; c++)
      for (int i = 0; i < WIDTH; i++) {
        double sum = L[l].near.b[i];
        for (int j = 0, at = c - NEAR / 2; j < NEAR; j++, at++)
          if (at >= 0 && at < cols) sum += L[l].near.w[i * NEAR + j] * z[at * 2 * WIDTH + i] * sigma(z[(at * 2 + 1) * WIDTH + i]);
        near[c * WIDTH + i] = (sum - L[l].mean[i]) / sqrt(L[l].var[i] + 1e-5) * L[l].bn.w[i] + L[l].bn.b[i];
      }
    free(z), plus(x, through(L[l].thin, curved(near, all), cols), all, 1);
    plus(x, through(L[l].down2, curved(through(L[l].up2, levelled(L[l].n2, x, cols), cols), (size_t)cols * INNER), cols), all, 0.5);
    y = levelled(L[l].no, x, cols), free(x), x = y;
  }
  return x;
}

// How far `got` is from `want`, by the size of it.
static double apart(const float *got, const double *want, size_t n) {
  double off = 0, size = 0;
  for (size_t i = 0; i < n; i++) off += pow(got[i] - want[i], 2), size += want[i] * want[i];
  return sqrt(off / size);
}

// Twice what the rounding makes.
#if STEP == 4
#define CLOSE 0.024
#else
#define CLOSE 0.014
#endif

static void window(int samples) {
  float *pcm = malloc(samples * sizeof(float));
  for (int i = 0; i < samples; i++) pcm[i] = rnd() * 0.2f * (float)sin(i * 1e-3);
  const int cols = (samples / HOP + 7) / 8, said = subbot_english(pcm, samples, NULL);
  double *want = encoded(pcm, samples, cols);
  const double off = apart(g_x, want, (size_t)cols * WIDTH);
  check(said >= 0 && off < CLOSE, "what a window comes to", samples, off);
  free(pcm), free(want);
}

static bool always(void *x) { (void)x; return true; }

int main(void) {
  weigh();
  window(700), window(16000 * 0.93), window(16000 * 2.6 + 77);
  // Three tokens after another, and what the next one is chosen by.
  float h[HIDDEN] = {0}, c[HIDDEN] = {0}, out[HIDDEN], y[UP(TOKENS + LENGTHS, PAIR)];
  double hd[HIDDEN] = {0}, cd[HIDDEN] = {0};
  for (int n = 0; n < 4; n++) {
    const int token = n ? 7 * n : -1;
    double x[HIDDEN];
    for (int i = 0; i < HIDDEN; i++) x[i] = n ? g_words[token * HIDDEN + i] : 0;
    double *a = product(g_lx, x, 1), *b = product(g_lh, hd, 1);
    for (int i = 0; i < HIDDEN; i++) {
      double g[4];
      for (int k = 0; k < 4; k++) g[k] = a[k * HIDDEN + i] + b[k * HIDDEN + i];
      cd[i] = cd[i] * sigma(g[1]) + tanh(g[2]) * sigma(g[0]), hd[i] = tanh(cd[i]) * sigma(g[3]);
    }
    double *want = product(g_jp, hd, 1);
    remember(token, h, c, out);
    check(apart(out, want, HIDDEN) < CLOSE, "what was said before", n, apart(out, want, HIDDEN));
    positive(out, HIDDEN), mul_one(&g_jout, out, y);
    double *next = through(g_jo, over(want, HIDDEN), 1);
    check(apart(y, next, TOKENS + LENGTHS) < CLOSE, "what comes next", n, apart(y, next, TOKENS + LENGTHS));
    free(a), free(b), free(next);
  }
  static float quiet[RATE * 20];
  check(subbot_english(quiet, 200, NULL) == 0 && subbot_english(quiet, RATE * 20, NULL) < 0 && subbot_english(quiet, RATE, always) < 0, "what it leaves", 0, 0);
  check(subbot_english(quiet, LONGEST * 8 * HOP, NULL) >= 0, "the longest window", 0, 0);
  printf("parakeet: %d checks, %d wrong\n", g_ran, g_bad);
  return g_bad ? 1 : 0;
}
