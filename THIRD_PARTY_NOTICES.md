# Third-Party Notices

The generated artifacts in `dist/` and build/runtime flow may involve these
third-party components:

- Emscripten SDK (MIT License)
  - https://emscripten.org/docs/introducing_emscripten/emscripten_license.html
- LLVM Project (Apache 2.0 with LLVM Exceptions)
  - https://llvm.org/LICENSE.txt
- flang-wasm container image
  - `ghcr.io/r-wasm/flang-wasm:v20.1.4`
- MYSTRAN upstream source (MIT License)
  - https://github.com/MYSTRANsolver/MYSTRAN
- SuperLU / SuperLU_MT (via MYSTRAN submodules)
  - https://github.com/xiaoyeli/superlu
  - https://github.com/xiaoyeli/superlu_mt
- METIS 5.1.0, including GKlib (Apache License 2.0)
  - Copyright 1995–2013, Regents of the University of Minnesota.
  - [License text](LICENSE-METIS)
- QDLDL 0.1.8 (Apache License 2.0)
  - Copyright 2018, Paul Goulart, Bartolomeo Stellato, Goran Banjac, The OSQP developers.
  - [License text](LICENSE-METIS)
- netlib f2c source (used in build toolchain)
  - https://www.netlib.org/f2c/

This repository does not redistribute the full toolchains. Use the links above
for their license texts and notices.

