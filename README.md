[![make.fun bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Kodoku05/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Kodoku05/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/competitions/png-squeeze-01-run-20261127)

# PNG Squeeze

A deterministic, lossless screenshot compressor for the 27 November 2026 make.fun PNG bounty. Written from scratch in one file, using only Node's filesystem, path, and zlib builtins. No dependencies or installation step.

Run with Node 22.18 or newer:

```sh
node main.ts
```

The default paths are `/input/<id>/image.png` and `/output/<id>/image.png`. For local use:

```sh
MAKEFUN_INPUT_DIR=/path/to/input MAKEFUN_OUTPUT_DIR=/tmp/squeezed node main.ts
```

The encoder preserves all four channels, including RGB under zero alpha. It considers frequency and luminance palettes, greyscale, RGB, alpha channels, and exact transparency keys. Each form is screened with all five fixed filters, minimum signed residuals, and distinct byte pairs. The leading forms receive a sequential five-way filter search with a 32 KiB dictionary.

Final compression compares zlib level 9 in default and filtered modes with an original DEFLATE implementation: bounded hash chains, additional run-aware and eight-byte indices, lazy initial parsing, iterative dynamic programming, length-limited Huffman coding, and recursive block splitting. Dynamic, fixed, and stored blocks compete by encoded cost. The smallest actual stream is written in a single IDAT, with PNG CRC-32 and zlib Adler-32 checksums.

Search limits depend only on input size. The program uses no clock, randomness, network, subprocesses, or external assets. Identical inputs produce identical output bytes.

Local validation with Node 22.23.4: **761,461** on the practice set against the house baseline's **420,399**, and **770,944** on an independently generated seed against **290,876**. All 16 images decode pixel-exactly with the kit checker. Full runs took 46.569 seconds and 53.198 seconds respectively on the development machine; practice peak RSS was about 390 MiB. Tests and generated images are kept outside this repository.

Licensed under MIT.
