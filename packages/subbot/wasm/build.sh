#!/usr/bin/env bash
# Builds packages/subbot/wasm/dist from whisper.cpp at a pinned commit: subbot.js, the three
# engines it runs, subbot.wasm, subbot-bytes.wasm and subbot-relaxed.wasm, which differ in
# how they multiply (multiply.h), and subbot-vad.bin, the voice detector's weights. engine.ts
# picks the engine.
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
#   - a model can come in parts, and be used before the rarest words are in; the encoder's
#     pass can be had by itself; and a computation can be stopped between two steps
#   - language detection is given the window's length and its encoder pass is kept;
#     whisper.cpp encoded thirty seconds for it, and then the window a second time
#   - nothing is padded to 256 positions, and the last words end where the audio does
#   - float caches, logits for the last token of a prompt alone, no 93 MB set aside for
#     logits, compute buffers for a window rather than for thirty seconds
#   - matrix products, attention, both convolutions, GELU and what is done to the logits go
#     to kernels.c, and the spectrogram is made four frames at a time
#   - the no-speech probability is read where the model writes it, and the words of a line
#     get its whole time, not what is left after the timestamps in it
#   - the language the window sounds like most is read there too
git -C "$src" checkout -q -f "$PIN"
git -C "$src" apply "$here/whisper.patch"

# ggml's errors name the file they are in: from its own folder on, not this machine's.
files="-ffile-prefix-map=$src/="
# ggml sets 74 MB aside in each of five schedulers for tensors copied between processors.
# There is one processor. Its own way of laying weights out (REPACK) would undo ours.
emcmake cmake -S "$src" -B "$bld" -DCMAKE_BUILD_TYPE=Release -DCMAKE_C_FLAGS="$files" \
  -DCMAKE_CXX_FLAGS="$files -DGGML_SCHED_MAX_SPLIT_INPUTS=1" -DGGML_CPU_REPACK=OFF \
  -DBUILD_SHARED_LIBS=OFF -DWHISPER_BUILD_EXAMPLES=OFF -DWHISPER_BUILD_TESTS=OFF \
  -DWHISPER_BUILD_SERVER=OFF -DGGML_OPENMP=OFF -DGGML_NATIVE=OFF -DWHISPER_WASM_SINGLE_FILE=OFF \
  -DGGML_WASM_SINGLE_FILE=OFF >/dev/null
cmake --build "$bld" --target whisper -j"$(nproc)" >/dev/null
libs=$(find "$bld" -name '*.a' | sort)

# The tests run in node with every build, the relaxed one as ARM and as x86 multiply: what
# this machine does is one of the two or neither.
ours=(emcc -msimd128 -std=c17 "$files" -I"$src/ggml/include" -I"$src/ggml/src" -I"$src/ggml/src/ggml-cpu")
for how in "" -DBYTES "-mrelaxed-simd -DEMULATE=0" "-mrelaxed-simd -DEMULATE=0x80"; do
  # shellcheck disable=SC2086
  "${ours[@]}" -O2 $how "$here"/{kernels.c,vad.c,kernels.test.c} -sENVIRONMENT=node -sALLOW_MEMORY_GROWTH=1 -o "$bld/kernels.test.js"
  node --no-liftoff "$bld/kernels.test.js"
  # shellcheck disable=SC2086
  "${ours[@]}" -O2 $how "$here"/{kernels.c,parakeet.test.c} -sENVIRONMENT=node -sALLOW_MEMORY_GROWTH=1 -sSTACK_SIZE=1MB -o "$bld/parakeet.test.js"
  node --no-liftoff "$bld/parakeet.test.js"
done

mkdir -p "$out"
# wasm-opt puts every function with one caller into that caller. Without a limit all of ggml's
# steps are one function of 310 KB, which a browser takes 40 ms to compile and a second to
# optimise, both while the first window is under way.
build() { # <name of the engine> [flag]
  local to="$bld/$1"
  mkdir -p "$to"
  for f in kernels parakeet vad; do "${ours[@]}" -O3 ${2:+"$2"} -c "$here/$f.c" -o "$to/$f.o"; done
  # shellcheck disable=SC2086
  em++ -O3 -msimd128 -std=c++17 "$files" \
    "$here/subbot.cpp" "$to"/{kernels,parakeet,vad}.o \
    -I"$src/include" -I"$src/ggml/include" -I"$src/examples" $libs \
    --bind --js-library "$here/rest.js" \
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createSubbot -sENVIRONMENT=worker \
    -sINITIAL_MEMORY=64MB -sMAXIMUM_MEMORY=2048MB -sALLOW_MEMORY_GROWTH=1 -sSTACK_SIZE=1MB \
    -sFILESYSTEM=0 -sASSERTIONS=0 -sDYNAMIC_EXECUTION=0 \
    -sEXPORTED_RUNTIME_METHODS='["UTF8ToString"]' \
    -sBINARYEN_EXTRA_PASSES=--one-caller-inline-max-function-size=300 \
    -o "$to/subbot.js"
  cp "$to/subbot.wasm" "$out/$1.wasm"
}
build subbot
build subbot-bytes -DBYTES
build subbot-relaxed -mrelaxed-simd
cp "$bld/subbot/subbot.js" "$out/"
node "$here/silero.mjs" "$src/models/for-tests-silero-v6.2.0-ggml.bin" "$out/subbot-vad.bin"
# One glue runs all three.
for one in subbot-bytes subbot-relaxed; do cmp "$bld/$one/subbot.js" "$out/subbot.js"; done
ls -la "$out"
