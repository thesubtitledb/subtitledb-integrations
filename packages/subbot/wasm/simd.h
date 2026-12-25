// What multiply.h, vad.c and parakeet.c share.
#pragma once
#include <stdint.h>
#include <wasm_simd128.h>

#ifdef __wasm_relaxed_simd__
#define FMA(a, b, c) wasm_f32x4_relaxed_madd(a, b, c)
#else
#define FMA(a, b, c) wasm_f32x4_add(wasm_f32x4_mul(a, b), c)
#endif

// Half to float by scaling the exponent, right for subnormals too.
static inline float half(uint16_t h) {
  union {
    uint32_t u;
    float f;
  } v = {(uint32_t)(h & 0x7fff) << 13};
  v.f *= 0x1p112f;
  return h & 0x8000 ? -v.f : v.f;
}

// The spectrum of `n` values, `step` apart in `x`, of four frames at a time: up to the
// middle, the real and the imaginary part of each. `cs` and `sn` have the cosine and the sine
// of a turn in as many steps as there are values. What `out` has room for behind it is used.
static void fft(const v128_t *x, int n, int step, const float *cs, const float *sn, v128_t *out) {
  if (n == 1) {
    out[0] = *x, out[1] = wasm_f32x4_const_splat(0);
    return;
  }
  v128_t *a = out + n + 2, *b = a + n / 2 + 2;
  fft(x, n / 2, 2 * step, cs, sn, a);
  fft(x + step, n / 2, 2 * step, cs, sn, b);
  for (int k = 0; k <= n / 4; k++) {
    const v128_t c = wasm_f32x4_splat(cs[k * step]), s = wasm_f32x4_splat(sn[k * step]);
    const v128_t re = wasm_f32x4_add(wasm_f32x4_mul(b[2 * k], c), wasm_f32x4_mul(b[2 * k + 1], s));
    const v128_t im = wasm_f32x4_sub(wasm_f32x4_mul(b[2 * k + 1], c), wasm_f32x4_mul(b[2 * k], s));
    out[n - 2 * k] = wasm_f32x4_sub(a[2 * k], re), out[n - 2 * k + 1] = wasm_f32x4_sub(im, a[2 * k + 1]);
    out[2 * k] = wasm_f32x4_add(a[2 * k], re), out[2 * k + 1] = wasm_f32x4_add(a[2 * k + 1], im);
  }
}
