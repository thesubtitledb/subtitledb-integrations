#!/usr/bin/env bash
# Builds packages/subbot/wasm/dist/subbot.{js,wasm} from whisper.cpp at a pinned commit.
#
# Needs emsdk on PATH (emcc, em++, emcmake; the build in dist is from 7.0.5), cmake and
# node. Single thread on purpose: a pthread build needs SharedArrayBuffer, which needs
# COOP and COEP on the host page, and the helper runs on pages we do not control. WASM
# SIMD is on; every browser that runs ES2022 has it. DYNAMIC_EXECUTION=0 keeps eval and
# new Function out of the glue: the browser extension runs this build under a CSP that
# forbids both.
#
#   WHISPER_SRC   a whisper.cpp checkout to use instead of cloning; changes in it are lost
#   BUILD_DIR     where to configure (default: ../../../.build/whisper under the repo)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
PIN="231638a"
src="${WHISPER_SRC:-$repo/.build/whisper.cpp}"
bld="${BUILD_DIR:-$repo/.build/whisper-wasm}"
out="$here/dist"

if [ ! -d "$src/.git" ]; then
  git clone -q -c core.autocrlf=false https://github.com/ggml-org/whisper.cpp.git "$src"
fi
# whisper.patch, each change marked "subbot" in the source it touches:
#   - language detection is given the window's length and its encoder pass is kept;
#     whisper.cpp encoded thirty seconds for it, and then the window a second time
#   - nothing is padded to 256 positions, and the last words end where the audio does
#   - float caches, logits for the last token of a prompt alone, no 93 MB set aside for
#     logits, compute buffers for a window rather than for thirty seconds
#   - matrix products go to kernels.c first, and exp, softmax, GELU and the float
#     product get SIMD on WASM, where ggml has none
#   - the no-speech probability is read where the model writes it, and the words of a line
#     get its whole time, not what is left after the timestamps in it
git -C "$src" checkout -q -f "$PIN"
git -C "$src" apply "$here/whisper.patch"

# ggml sets 74 MB aside in each of five schedulers for tensors copied between processors.
# There is one processor.
emcmake cmake -S "$src" -B "$bld" -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_CXX_FLAGS=-DGGML_SCHED_MAX_SPLIT_INPUTS=1 \
  -DBUILD_SHARED_LIBS=OFF -DWHISPER_BUILD_EXAMPLES=OFF -DWHISPER_BUILD_TESTS=OFF \
  -DWHISPER_BUILD_SERVER=OFF -DGGML_OPENMP=OFF -DGGML_NATIVE=OFF -DWHISPER_WASM_SINGLE_FILE=OFF \
  -DGGML_WASM_SINGLE_FILE=OFF >/dev/null
cmake --build "$bld" --target whisper -j"$(nproc)" >/dev/null
libs=$(find "$bld" -name '*.a' | sort)

kernels=(emcc -O3 -msimd128 -std=c17 -I"$src/ggml/include" -I"$src/ggml/src" -I"$src/ggml/src/ggml-cpu")
"${kernels[@]}" "$here/kernels.c" "$here/kernels.test.c" -sENVIRONMENT=node -sALLOW_MEMORY_GROWTH=1 -o "$bld/kernels.test.js"
node "$bld/kernels.test.js"
"${kernels[@]}" -c "$here/kernels.c" -o "$bld/kernels.o"

mkdir -p "$out"
em++ -O3 -msimd128 -std=c++17 \
  "$here/subbot.cpp" "$bld/kernels.o" -I"$src/include" -I"$src/ggml/include" -I"$src/examples" \
  $libs \
  --bind \
  -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createSubbot -sENVIRONMENT=worker \
  -sINITIAL_MEMORY=64MB -sMAXIMUM_MEMORY=2048MB -sALLOW_MEMORY_GROWTH=1 -sSTACK_SIZE=1MB \
  -sFILESYSTEM=0 -sASSERTIONS=0 -sDYNAMIC_EXECUTION=0 \
  -sEXPORTED_RUNTIME_METHODS='["UTF8ToString"]' \
  -o "$out/subbot.js"
ls -la "$out"
