#!/bin/sh
# Build solver.c -> solver.wasm, then embed it into ../ai.js. Needs clang + lld.
set -e
cd "$(dirname "$0")"
clang --target=wasm32 -O3 -ffp-contract=off -mbulk-memory -nostdlib -fvisibility=hidden \
  -Wl,--no-entry -Wl,--export-dynamic -Wl,--strip-all -Wl,-z,stack-size=65536 -o solver.wasm solver.c
node -e 'const fs=require("fs");const b=fs.readFileSync("solver.wasm").toString("base64");const t=fs.readFileSync("ai.template.js","utf8");if(!t.includes("__WASM_BASE64__"))throw 1;fs.writeFileSync("../ai.js",t.replace("__WASM_BASE64__",b))'
echo "built ../ai.js"
rm -f solver.wasm
