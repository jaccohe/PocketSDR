#!/bin/sh
# Builds public/mbelib.wasm from wasm/mbelib (needs clang with the wasm32 target and wasm-ld).
set -e
cd "$(dirname "$0")/../wasm/mbelib"
clang --target=wasm32 -O2 -nostdlib -ffreestanding -Ishim -I. -Wno-everything \
  -Wl,--no-entry -Wl,--strip-all \
  -Wl,--export=decode -Wl,--export=reset -Wl,--export=frame_ptr -Wl,--export=audio_ptr -Wl,--export=errors_ptr \
  -Wl,--allow-undefined -o ../../public/mbelib.wasm glue.c mbelib.c ambe3600x2450.c ecc.c
ls -l ../../public/mbelib.wasm
