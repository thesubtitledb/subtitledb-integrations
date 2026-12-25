// What kernels.c and vad.c share.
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
