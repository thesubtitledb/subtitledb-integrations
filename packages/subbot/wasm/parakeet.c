// English speech to text: NVIDIA's Parakeet TDT-CTC 110M on one WASM SIMD thread.
//
// A FastConformer and a transducer, written out over the integer kernels of multiply.h.
// Convolutions bring the spectrogram down to a position for each 80 ms, seventeen layers
// look at all of them, and then the transducer says for the position it is at which token
// comes next, if any, and how many positions that one takes.
#include "ggml.h"
#include "multiply.h"

#ifndef LAYERS
#define LAYERS 17
#endif
#define WIDTH 512 // values of a position
#define HEADS 8
#define HEAD (WIDTH / HEADS)
#define INNER 2048
#define NEAR 9 // positions a layer's convolution looks at
#define BANDS 80
#define CHANNELS 256
#define HIDDEN 640
#define NOTHING 1024 // the token that says so
#define TOKENS (NOTHING + 1)
#define LENGTHS 5 // positions a token may take: 0 to 4
#define MOST 10   // tokens that take none in a row
#define RATE 16000
#define HOP 160
#define FRAME 512
#define WINDOW 400
#define BINS (FRAME / 2 + 1)
#define EPS 1e-5f
#define LONGEST 232 // positions of a window: 18 seconds and a half
#define UP(n, k) (((n) + (k) - 1) / (k) * (k))
#define TURN 6.283185307179586

// kernels.c
int subbot_top(const float *x, int n);
void subbot_logprobs(const float *x, int n, float *out);

// Rows of weights, four side by side, and what is added to each row's sum.
typedef struct {
  int in, out;
  weights *w;
  float *b;
} matrix;
typedef struct {
  float w[WIDTH], b[WIDTH];
} norm;
typedef struct {
  norm n1, na, nc, n2, no, bn;
  matrix up1, down1, q, k, v, o, pos, wide, thin, up2, down2;
  float u[WIDTH], uv[WIDTH], mean[WIDTH], var[WIDTH];
  float near[NEAR + 1][WIDTH];
  weights *where; // for each head, how much a distance matters: `ready` has the order
} layer;

static layer g_layer[LAYERS];
static float g_c0[10][CHANNELS], g_c2[10][CHANNELS], g_c5[10][CHANNELS];
static matrix g_c3, g_c6, g_out, g_wx, g_wh, g_jenc, g_jpred, g_jout;
static float g_embed[TOKENS][HIDDEN], g_gates[4 * HIDDEN];

// The file's tensors, `out` rows of `in` values each: `name`.weight, which it may leave off,
// and `name`.bias where there is one. In TURNED ones the rows become columns. What is added
// lies behind the weights, but for a matrix. A layer's name comes after enc.blocks.<n>.
enum { FLOATS, TURNED, MATRIX };
static const struct part {
  const char *name;
  int kind, in, out;
  void *at;
} PARTS[] = {
    {"norm_ff1", FLOATS, WIDTH, 1, &g_layer->n1},
    {"ff1.linear1", MATRIX, WIDTH, INNER, &g_layer->up1},
    {"ff1.linear2", MATRIX, INNER, WIDTH, &g_layer->down1},
    {"norm_attn", FLOATS, WIDTH, 1, &g_layer->na},
    {"attn.linear_q", MATRIX, WIDTH, WIDTH, &g_layer->q},
    {"attn.linear_k", MATRIX, WIDTH, WIDTH, &g_layer->k},
    {"attn.linear_v", MATRIX, WIDTH, WIDTH, &g_layer->v},
    {"attn.linear_out", MATRIX, WIDTH, WIDTH, &g_layer->o},
    {"attn.linear_pos", MATRIX, WIDTH, WIDTH, &g_layer->pos},
    {"attn.pos_bias_u", FLOATS, WIDTH, 1, &g_layer->u},
    {"attn.pos_bias_v", FLOATS, WIDTH, 1, &g_layer->uv},
    {"norm_conv", FLOATS, WIDTH, 1, &g_layer->nc},
    {"conv.pointwise1", MATRIX, WIDTH, 2 * WIDTH, &g_layer->wide},
    {"conv.depthwise", TURNED, NEAR, WIDTH, &g_layer->near},
    {"conv.bn", FLOATS, WIDTH, 1, &g_layer->bn},
    {"conv.bn.running_mean", FLOATS, WIDTH, 1, &g_layer->mean},
    {"conv.bn.running_var", FLOATS, WIDTH, 1, &g_layer->var},
    {"conv.pointwise2", MATRIX, WIDTH, WIDTH, &g_layer->thin},
    {"norm_ff2", FLOATS, WIDTH, 1, &g_layer->n2},
    {"ff2.linear1", MATRIX, WIDTH, INNER, &g_layer->up2},
    {"ff2.linear2", MATRIX, INNER, WIDTH, &g_layer->down2},
    {"norm_out", FLOATS, WIDTH, 1, &g_layer->no},
    {"enc.pre_encode.conv.0", TURNED, 9, CHANNELS, g_c0},
    {"enc.pre_encode.conv.2", TURNED, 9, CHANNELS, g_c2},
    {"enc.pre_encode.conv.3", MATRIX, CHANNELS, CHANNELS, &g_c3},
    {"enc.pre_encode.conv.5", TURNED, 9, CHANNELS, g_c5},
    {"enc.pre_encode.conv.6", MATRIX, CHANNELS, CHANNELS, &g_c6},
    {"enc.pre_encode.out", MATRIX, BANDS / 8 * CHANNELS, WIDTH, &g_out},
    {"pred.embed", FLOATS, HIDDEN, TOKENS, g_embed},
    {"pred.lstm.0.Wx", MATRIX, HIDDEN, 4 * HIDDEN, &g_wx},
    {"pred.lstm.0.Wh", MATRIX, HIDDEN, 4 * HIDDEN, &g_wh},
    {"pred.lstm.0.bias", FLOATS, 4 * HIDDEN, 1, g_gates},
    {"joint.enc", MATRIX, WIDTH, HIDDEN, &g_jenc},
    {"joint.pred", MATRIX, HIDDEN, HIDDEN, &g_jpred},
    {"joint.out", MATRIX, HIDDEN, TOKENS + LENGTHS, &g_jout},
};
#define ALL (39 * LAYERS + 22) // tensors in the file

// ---- the file's weights ----

static void *take(size_t bytes) {
  void *p = aligned_alloc(16, UP(bytes, 16));
  if (!p) abort();
  return p;
}
static float *floats(size_t n) { return take(n * sizeof(float)); }

static void read(int type, const void *data, int64_t n, float *out) {
  if (type == GGML_TYPE_F32) memcpy(out, data, n * sizeof(float));
  else ggml_get_type_traits(type)->to_float(data, out, n);
}

// Four rows of `n` floats to weights.
static void four_rows(const float *rows, int n, weights *out) {
  for (int b = 0; b < n; b += BLOCK) {
    const float *run[ROWS] = {rows + b, rows + n + b, rows + 2 * n + b, rows + 3 * n + b};
    v128_t v[BLOCK];
    across(run, v);
    to_weights(v, out++);
  }
}

static int g_found;

// One tensor of the file, `count` values as ggml keeps them. False when it is not one of
// this model's.
bool subbot_english_tensor(const char *name, int type, int64_t count, const void *data) {
  long l = 0;
  if (!strncmp(name, "enc.blocks.", 11)) {
    char *rest;
    l = strtol(name + 11, &rest, 10);
    if (l < 0 || l >= LAYERS || *rest != '.') return false;
    name = rest + 1;
  }
  for (const struct part *p = PARTS; p < PARTS + sizeof PARTS / sizeof *PARTS; p++) {
    const size_t n = strlen(p->name);
    const char *end = name + n;
    if (strncmp(name, p->name, n) || (*end && strcmp(end, ".weight") && strcmp(end, ".bias"))) continue;
    const bool added = !strcmp(end, ".bias");
    float *to = (float *)((char *)p->at + l * sizeof(layer));
    if (count != (added ? p->kind == FLOATS ? p->in : p->out : p->in * p->out)) return false;
    g_found++;
    if (p->kind != MATRIX) {
      if (added) to += p->in * p->out;
      if (added || p->kind == FLOATS) return read(type, data, count, to), true;
      float *was = floats(count);
      read(type, data, count, was);
      for (int64_t i = 0; i < count; i++) to[i % p->in * p->out + i / p->in] = was[i];
      return free(was), true;
    }
    matrix *m = (matrix *)to;
    if (!m->w) {
      m->in = p->in, m->out = UP(p->out, PAIR);
      m->w = take((size_t)m->out * m->in / BLOCK * sizeof(q8_block));
      m->b = memset(floats(m->out), 0, m->out * sizeof(float));
    }
    if (added) return read(type, data, count, m->b), true;
    float *rows = floats(ROWS * m->in);
    for (int r = 0; r < m->out; r += ROWS) {
      memset(rows, 0, ROWS * m->in * sizeof(float));
      for (int k = 0; k < ROWS && r + k < p->out; k++) read(type, (const char *)data + (r + k) * ggml_row_size(type, m->in), m->in, rows + k * m->in);
      four_rows(rows, m->in, m->w + r / ROWS * (m->in / BLOCK));
    }
    return free(rows), true;
  }
  return false;
}

// ---- products ----

static float *g_mel, *g_x, *g_y, *g_z; // the spectrogram, the positions, and what is made of them on the way
static acts *g_acts;
static v128_t *g_score, *g_far;
static bool (*g_stops)(void *);
static bool g_stopped;

static void pack(const float *x, int cols, int n, acts *to) {
  for (int c = 0; c < cols; c += 4) four_acts((const char *)x, n * sizeof(float), c, cols, n / BLOCK, to + c / 4 * (n / BLOCK));
}

// `cols` columns as `pack` left them, times the matrix: a run of sums for each column.
static void times(const matrix *m, const acts *x, int cols, float *y) {
  const int nb = m->in / BLOCK;
  for (int t = 0; t < m->out; t += TILE) {
    if (g_stopped || (g_stopped = g_stops && g_stops(NULL))) return;
    for (int c = 0; c < cols; c += 4)
      for (int r = t; r < t + TILE && r < m->out; r += PAIR) {
        v128_t f[4][2];
        by_four(nb, m->w + r / ROWS * nb, x + c / 4 * nb, f);
        const v128_t b0 = wasm_v128_load(m->b + r), b1 = wasm_v128_load(m->b + r + 4);
        for (int k = 0; k < 4 && c + k < cols; k++) {
          float *to = y + (size_t)(c + k) * m->out + r;
          wasm_v128_store(to, wasm_f32x4_add(f[k][0], b0)), wasm_v128_store(to + 4, wasm_f32x4_add(f[k][1], b1));
        }
      }
  }
}
static void mul(const matrix *m, const float *x, int cols, float *y) {
  pack(x, cols, m->in, g_acts);
  times(m, g_acts, cols, y);
}
static void mul_one(const matrix *m, const float *x, float *y) {
  one_acts(x, m->in / BLOCK, g_acts);
  one_col(m->out / ROWS, m->in / BLOCK, m->w, g_acts, y);
  for (int r = 0; r < m->out; r++) y[r] += m->b[r];
}

static inline v128_t sigmoid(v128_t x) {
  const v128_t one = wasm_f32x4_const_splat(1), t = expo(wasm_f32x4_neg(wasm_f32x4_abs(x)));
  return wasm_f32x4_div(wasm_v128_bitselect(t, one, wasm_f32x4_lt(x, wasm_f32x4_const_splat(0))), wasm_f32x4_add(one, t));
}
static inline v128_t swish(v128_t x) { return wasm_f32x4_mul(x, sigmoid(x)); }
static void positive(float *x, size_t n) {
  for (size_t i = 0; i < n; i += 4) wasm_v128_store(x + i, wasm_f32x4_pmax(wasm_v128_load(x + i), wasm_f32x4_const_splat(0)));
}
static void add(float *x, const float *y, size_t n, float by) {
  for (size_t i = 0; i < n; i += 4) wasm_v128_store(x + i, FMA(wasm_v128_load(y + i), wasm_f32x4_splat(by), wasm_v128_load(x + i)));
}

// Each position's values brought to a mean of 0 and a deviation of 1, then weighed.
static void level(const norm *n, const float *x, int cols, float *y) {
  for (int c = 0; c < cols; c++, x += WIDTH, y += WIDTH) {
    float s[4];
    v128_t sum = wasm_f32x4_const_splat(0), sq = sum;
    for (int i = 0; i < WIDTH; i += 4) sum = wasm_f32x4_add(sum, wasm_v128_load(x + i));
    wasm_v128_store(s, sum);
    const v128_t mean = wasm_f32x4_splat((s[0] + s[1] + s[2] + s[3]) / WIDTH);
    for (int i = 0; i < WIDTH; i += 4) {
      const v128_t d = wasm_f32x4_sub(wasm_v128_load(x + i), mean);
      sq = FMA(d, d, sq);
    }
    wasm_v128_store(s, sq);
    const v128_t by = wasm_f32x4_splat(1 / sqrtf((s[0] + s[1] + s[2] + s[3]) / WIDTH + EPS));
    for (int i = 0; i < WIDTH; i += 4)
      wasm_v128_store(y + i, FMA(wasm_f32x4_mul(wasm_f32x4_sub(wasm_v128_load(x + i), mean), by), wasm_v128_load(n->w + i), wasm_v128_load(n->b + i)));
  }
}

// ---- a layer ----

static void forward(const norm *n, const matrix *up, const matrix *down, float *x, int cols) {
  level(n, x, cols, g_y);
  mul(up, g_y, cols, g_z);
  for (size_t i = 0; i < (size_t)cols * INNER; i += 4) wasm_v128_store(g_z + i, swish(wasm_v128_load(g_z + i)));
  mul(down, g_z, cols, g_y);
  add(x, g_y, (size_t)cols * WIDTH, 0.5f);
}

static void near(const layer *l, float *x, int cols) {
  level(&l->nc, x, cols, g_y);
  mul(&l->wide, g_y, cols, g_z);
  for (int c = 0; c < cols; c++) { // the second half says how much of the first goes on
    const float *z = g_z + c * 2 * WIDTH;
    for (int i = 0; i < WIDTH; i += 4) wasm_v128_store(g_y + c * WIDTH + i, wasm_f32x4_mul(wasm_v128_load(z + i), sigmoid(wasm_v128_load(z + WIDTH + i))));
  }
  for (int c = 0; c < cols; c++)
    for (int i = 0; i < WIDTH; i += 16) {
      v128_t s[4];
      for (int j = 0; j < 4; j++) s[j] = wasm_v128_load(l->near[NEAR] + i + 4 * j);
      for (int k = 0; k < NEAR; k++) {
        const int at = c + k - NEAR / 2;
        if (at < 0 || at >= cols) continue;
        for (int j = 0; j < 4; j++) s[j] = FMA(wasm_v128_load(l->near[k] + i + 4 * j), wasm_v128_load(g_y + at * WIDTH + i + 4 * j), s[j]);
      }
      for (int j = 0; j < 4; j++) wasm_v128_store(g_z + c * WIDTH + i + 4 * j, swish(s[j]));
    }
  mul(&l->thin, g_z, cols, g_y);
  add(x, g_y, (size_t)cols * WIDTH, 1);
}

// Every position looks at every other, by what they say and by how far apart they are.
#define FAR (UP(2 * LONGEST + PAIR, PAIR)) // rows of distances
static void attend(const layer *l, float *x, int cols) {
  float *q = g_z, *k = q + (size_t)cols * WIDTH, *v = k + (size_t)cols * WIDTH, *out = g_y;
  level(&l->na, x, cols, g_y);
  pack(g_y, cols, WIDTH, g_acts);
  times(&l->q, g_acts, cols, q), times(&l->k, g_acts, cols, k), times(&l->v, g_acts, cols, v);
  const int kb = HEAD / BLOCK, vb = blocks(cols), kg = groups_of(cols);
  weights *pk = scratch(0, (kg * kb + HEAD / ROWS * vb) * sizeof(weights)), *pv = pk + kg * kb;
  acts *y = scratch(1, (2 * kb + vb) * sizeof(acts)), *yv = y + kb;
  if (!pk || !y) abort();
  for (int h = 0; h < HEADS && !g_stopped; h++) {
    pack_head((char *)(k + h * HEAD), WIDTH * sizeof(float), (char *)(v + h * HEAD), WIDTH * sizeof(float), HEAD, cols, pk, pv);
    const weights *where = l->where + h * (FAR / ROWS) * kb;
    for (int c = 0; c < cols; c += 4) {
      float qu[4][HEAD], qv[4][HEAD];
      for (int i = 0; i < 4; i++)
        for (int j = 0; j < HEAD; j += 4) {
          const v128_t a = c + i < cols ? wasm_v128_load(q + (c + i) * WIDTH + h * HEAD + j) : wasm_f32x4_const_splat(0);
          wasm_v128_store(qu[i] + j, wasm_f32x4_add(a, wasm_v128_load(l->u + h * HEAD + j)));
          wasm_v128_store(qv[i] + j, wasm_f32x4_add(a, wasm_v128_load(l->uv + h * HEAD + j)));
        }
      four_acts((const char *)qu, sizeof qu[0], 0, 4, kb, y), four_acts((const char *)qv, sizeof qv[0], 0, 4, kb, yv);
      // The fourth of these positions starts at row `first` of the distances, each before it a
      // row later.
      const int first = LONGEST - c, start = first & ~(PAIR - 1);
      v128_t f[4][2], top = wasm_f32x4_const_splat(-1e30f);
      for (int r = start; r < first + 3 + cols; r += PAIR) {
        by_four(kb, where + r / ROWS * kb, yv, f);
        for (int i = 0; i < 2; i++) {
          v128_t t[4] = {f[0][i], f[1][i], f[2][i], f[3][i]};
          turn(t);
          memcpy(g_far + r - start + 4 * i, t, sizeof t);
        }
      }
      const v128_t *d = g_far + first - start;
      for (int r = 0; r < kg; r += 2) {
        by_four(kb, pk + r * kb, y, f);
        for (int i = 0; i < 2; i++) {
          v128_t t[4] = {f[0][i], f[1][i], f[2][i], f[3][i]};
          turn(t);
          for (int j = 0, p = (r + i) * ROWS; j < 4 && p + j < cols; j++) {
            const v128_t a = wasm_i32x4_shuffle(d[p + j + 3], d[p + j + 2], 0, 5, 0, 5), b = wasm_i32x4_shuffle(d[p + j + 1], d[p + j], 2, 7, 2, 7);
            g_score[p + j] = wasm_f32x4_add(t[j], wasm_i64x2_shuffle(a, b, 0, 2));
            top = wasm_f32x4_pmax(top, g_score[p + j]);
          }
        }
      }
      // By the root of HEAD.
      attended(g_score, cols, top, 0.125f, pv, HEAD, yv + kb, cols - c, (char *)(out + c * WIDTH + h * HEAD), WIDTH * sizeof(float));
    }
  }
  mul(&l->o, out, cols, g_z);
  add(x, g_z, (size_t)cols * WIDTH, 1);
}

// ---- from sound to positions ----

static float g_cos[FRAME], g_sin[FRAME], g_window[FRAME], g_band[BANDS][BINS];
static int g_low[BANDS], g_high[BANDS];

static double pitch(double m) { return m < 15 ? m * 200 / 3 : 1000 * exp(log(6.4) / 27 * (m - 15)); }
static void make_bands(void) {
  for (int i = 0; i < FRAME; i++) g_cos[i] = (float)cos(TURN * i / FRAME), g_sin[i] = (float)sin(TURN * i / FRAME);
  for (int i = 0; i < WINDOW; i++) g_window[(FRAME - WINDOW) / 2 + i] = (float)(0.5 - 0.5 * cos(TURN * i / (WINDOW - 1)));
  const double top = 15 + log(RATE / 2 / 1000.0) / (log(6.4) / 27);
  for (int m = 0; m < BANDS; m++) {
    const double a = pitch(top * m / (BANDS + 1)), b = pitch(top * (m + 1) / (BANDS + 1)), c = pitch(top * (m + 2) / (BANDS + 1));
    g_low[m] = BINS;
    for (int k = 0; k < BINS; k++) {
      const double f = (double)RATE * k / FRAME, w = fmin((f - a) / (b - a), (c - f) / (c - b));
      if (w <= 0) continue;
      g_band[m][k] = (float)(w * 2 / (c - a));
      if (g_low[m] > k) g_low[m] = k;
      g_high[m] = k + 1;
    }
  }
}

// The spectrogram: BANDS values for each hundredth of a second, each band levelled.
static void bands(const float *pcm, int n, int frames, float *mel) {
  v128_t in[FRAME], out[4 * FRAME + 64];
  for (int t = 0; t < frames; t += 4) {
    for (int i = 0; i < FRAME; i++) {
      float s[4];
      for (int k = 0; k < 4; k++) {
        const int at = (t + k) * HOP + i - FRAME / 2;
        s[k] = at < 0 || at >= n ? 0 : at ? pcm[at] - 0.97f * pcm[at - 1] : pcm[0];
      }
      in[i] = wasm_f32x4_mul(wasm_v128_load(s), wasm_f32x4_splat(g_window[i]));
    }
    fft(in, FRAME, 1, g_cos, g_sin, out);
    for (int k = 0; k < BINS; k++) out[k] = wasm_f32x4_add(wasm_f32x4_mul(out[2 * k], out[2 * k]), wasm_f32x4_mul(out[2 * k + 1], out[2 * k + 1]));
    for (int m = 0; m < BANDS; m++) {
      v128_t sum = wasm_f32x4_const_splat(0x1p-24f);
      for (int k = g_low[m]; k < g_high[m]; k++) sum = FMA(out[k], wasm_f32x4_splat(g_band[m][k]), sum);
      float s[4];
      wasm_v128_store(s, sum);
      for (int k = 0; k < 4 && t + k < frames; k++) mel[(t + k) * BANDS + m] = logf(s[k]);
    }
  }
  for (int m = 0; m < BANDS; m++) {
    double sum = 0, sq = 0;
    for (int t = 0; t < frames; t++) sum += mel[t * BANDS + m];
    const double mean = sum / frames;
    for (int t = 0; t < frames; t++) sq += (mel[t * BANDS + m] - mean) * (mel[t * BANDS + m] - mean);
    const double by = 1 / (sqrt(sq / (frames - 1)) + EPS);
    for (int t = 0; t < frames; t++) mel[t * BANDS + m] = (float)((mel[t * BANDS + m] - mean) * by);
  }
}

// A row of a convolution over 3 by 3 with every second place of either left out, each channel
// by itself. `x` has the row at the same place and its neighbours, or null, of `bands` times
// CHANNELS values. For the first convolution they have one value that all channels look at.
static void squares(const float w[10][CHANNELS], const float *const x[3], int bands, bool one, float *y) {
  for (int f = 0; f < bands; f += 2, y += CHANNELS)
    for (int c = 0; c < CHANNELS; c += 16) {
      v128_t s[4];
      for (int j = 0; j < 4; j++) s[j] = wasm_v128_load(w[9] + c + 4 * j);
      for (int k = 0; k < 9; k++) {
        const int at = f + k % 3 - 1;
        if (!x[k / 3] || at < 0 || at >= bands) continue;
        for (int j = 0; j < 4; j++) {
          const v128_t v = one ? wasm_v128_load32_splat(x[k / 3] + at) : wasm_v128_load(x[k / 3] + at * CHANNELS + c + 4 * j);
          s[j] = FMA(wasm_v128_load(w[k] + c + 4 * j), v, s[j]);
        }
      }
      for (int j = 0; j < 4; j++) wasm_v128_store(y + c + 4 * j, s[j]);
    }
}
// Row `at` and its neighbours of the `n` in `x`, which has room for `kept` of them, by turns.
static void beside(const float *x, int row, int n, int kept, int at, const float *out[3]) {
  for (int k = 0; k < 3; k++) out[k] = at + k < 1 || at + k > n ? NULL : x + (at + k - 1) % kept * row;
}

// The spectrogram to a position for each 80 ms, by three convolutions that halve it. Of the
// first two no more is kept than the next one looks at.
static int positions(const float *mel, int frames, float *out) {
  const int n1 = (frames + 1) / 2, n2 = (n1 + 1) / 2, n3 = (n2 + 1) / 2;
  const int s1 = BANDS / 2 * CHANNELS, s2 = BANDS / 4 * CHANNELS, s3 = BANDS / 8 * CHANNELS;
  float *a = g_z, *b = a + 3 * s1, *t = b + 3 * s2, *c = t + s2, *d = c + n3 * s3;
  const float *x[3];
  for (int i = 0, made1 = 0, made2 = 0; i < n3; i++) {
    for (; made2 < n2 && made2 <= 2 * i + 1; made2++) {
      for (; made1 < n1 && made1 <= 2 * made2 + 1; made1++) {
        beside(mel, BANDS, frames, frames, 2 * made1, x);
        squares(g_c0, x, BANDS, true, a + made1 % 3 * s1);
        positive(a + made1 % 3 * s1, s1);
      }
      beside(a, s1, n1, 3, 2 * made2, x);
      squares(g_c2, x, BANDS / 2, false, t);
      mul(&g_c3, t, BANDS / 4, b + made2 % 3 * s2);
      positive(b + made2 % 3 * s2, s2);
    }
    beside(b, s2, n2, 3, 2 * i, x);
    squares(g_c5, x, BANDS / 4, false, c + i * s3);
  }
  mul(&g_c6, c, n3 * BANDS / 8, d);
  positive(d, (size_t)n3 * s3);
  // Channel by channel, all bands of each.
  for (int i = 0; i < n3 * s3; i++) c[i / s3 * s3 + i % CHANNELS * (BANDS / 8) + i % s3 / CHANNELS] = d[i];
  mul(&g_out, c, n3, out);
  return n3;
}

// ---- from positions to words ----

// What the last window came to: each token, when it starts and ends in seconds, and how
// likely it is.
static float g_said[MOST * LONGEST][4];

// What was said so far, with one more token, or none at the start.
static void remember(int token, float *h, float *c, float *out) {
  static const float none[HIDDEN];
  float g[4 * HIDDEN], r[4 * HIDDEN];
  mul_one(&g_wx, token < 0 ? none : g_embed[token], g);
  mul_one(&g_wh, h, r);
  for (int i = 0; i < 4 * HIDDEN; i++) g[i] += r[i] + g_gates[i];
  for (int i = 0; i < HIDDEN; i++) { // let in, kept, new, let out
    c[i] = c[i] / (1 + expf(-g[HIDDEN + i])) + tanhf(g[2 * HIDDEN + i]) / (1 + expf(-g[i]));
    h[i] = tanhf(c[i]) / (1 + expf(-g[3 * HIDDEN + i]));
  }
  mul_one(&g_jpred, h, out);
}

static int tokens(const float *x, int cols) {
  float h[HIDDEN] = {0}, c[HIDDEN] = {0}, so_far[HIDDEN], y[UP(TOKENS + LENGTHS, PAIR)], p[TOKENS];
  int n = 0, here = 0;
  mul(&g_jenc, x, cols, g_y);
  remember(-1, h, c, so_far);
  for (int at = 0; at < cols && !g_stopped;) {
    memcpy(g_z, g_y + at * HIDDEN, HIDDEN * sizeof(float));
    add(g_z, so_far, HIDDEN, 1);
    positive(g_z, HIDDEN);
    mul_one(&g_jout, g_z, y);
    const int token = subbot_top(y, TOKENS), length = subbot_top(y + TOKENS, LENGTHS);
    if (token != NOTHING) {
      subbot_logprobs(y, TOKENS, p);
      const float said[] = {token, at * 0.08f, (at + length) * 0.08f, expf(p[token])};
      memcpy(g_said[n++], said, sizeof said);
      remember(token, h, c, so_far);
    }
    at += length;
    if (length) here = 0;
    else if (token == NOTHING || ++here == MOST) at++, here = 0;
  }
  return n;
}

// ---- all of it ----

// After the last tensor: what can be worked out before there is any sound. False when not
// all of them came.
bool subbot_english_ready(void) {
  if (g_found != ALL) return false;
  make_bands();
  g_mel = floats(8 * LONGEST * BANDS);
  g_x = floats(LONGEST * WIDTH);
  g_y = floats(LONGEST * HIDDEN);
  g_z = floats((LONGEST * 2 * BANDS / 8 + 7 * BANDS / 2) * CHANNELS);
  g_acts = take((LONGEST * BANDS / 8 / 4 + 1) * CHANNELS / BLOCK * sizeof(acts));
  g_score = take(UP(LONGEST, BLOCK) * sizeof(v128_t));
  g_far = take((LONGEST + 4 * PAIR) * sizeof(v128_t));
  // Row r is for a position r - LONGEST - 3 further on.
  float *wave = floats(FAR * WIDTH), *p = floats(FAR * WIDTH);
  acts *a = take(FAR / 4 * (WIDTH / BLOCK) * sizeof(acts));
  for (int r = 0; r < FAR; r++)
    for (int i = 0; i < WIDTH; i += 2) {
      const double x = (LONGEST + 3 - r) * exp(-log(10000.0) * i / WIDTH);
      wave[r * WIDTH + i] = (float)sin(x), wave[r * WIDTH + i + 1] = (float)cos(x);
    }
  pack(wave, FAR, WIDTH, a);
  for (layer *l = g_layer; l < g_layer + LAYERS; l++) {
    times(&l->pos, a, FAR, p);
    l->where = take((size_t)FAR * WIDTH / BLOCK * sizeof(q8_block));
    for (int h = 0; h < HEADS; h++)
      for (int r = 0; r < FAR; r += ROWS) {
        float rows[ROWS][HEAD];
        for (int k = 0; k < ROWS; k++) memcpy(rows[k], p + (r + k) * WIDTH + h * HEAD, sizeof rows[k]);
        four_rows(rows[0], HEAD, l->where + (h * FAR + r) / ROWS * (HEAD / BLOCK));
      }
    free(l->pos.w), free(l->pos.b);
    // The convolution's own levelling is always the same: it goes into its weights.
    for (int i = 0; i < WIDTH; i++) {
      const float by = l->bn.w[i] / sqrtf(l->var[i] + EPS);
      for (int k = 0; k <= NEAR; k++) l->near[k][i] = (l->near[k][i] - (k == NEAR) * l->mean[i]) * by;
      l->near[NEAR][i] += l->bn.b[i];
    }
  }
  free(wave), free(p), free(a);
  return true;
}

const float *subbot_english_said(void) { return g_said[0]; }

// Hears `n` samples: how many tokens were said in them. Below zero when `stops` said to stop,
// which it is asked every so often, or when there are too many.
int subbot_english(const float *pcm, int n, bool (*stops)(void *)) {
  const int frames = n / HOP;
  if (frames > 8 * LONGEST) return -1;
  if (frames < 2) return 0;
  g_stops = stops, g_stopped = false;
  bands(pcm, n, frames, g_mel);
  const int cols = positions(g_mel, frames, g_x);
  for (const layer *l = g_layer; l < g_layer + LAYERS && !g_stopped; l++) {
    forward(&l->n1, &l->up1, &l->down1, g_x, cols);
    attend(l, g_x, cols);
    near(l, g_x, cols);
    forward(&l->n2, &l->up2, &l->down2, g_x, cols);
    level(&l->no, g_x, cols, g_x);
  }
  const int said = tokens(g_x, cols);
  return g_stopped ? -1 : said;
}
