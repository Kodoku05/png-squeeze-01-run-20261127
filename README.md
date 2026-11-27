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

The encoder preserves all four channels, including RGB under zero alpha. Decoding unfilters and compacts scanlines inside the inflated buffer to avoid another full-image allocation. The encoder considers frequency and luminance palettes, greyscale, RGB, alpha channels, and exact transparency keys. It screens all five fixed filters, minimum signed residuals, and distinct byte pairs at zlib level 2, then checks the leading candidates at level 6. The leading forms receive a sequential five-way filter search with a 16 KiB dictionary and inexpensive raw-DEFLATE trials.

Final compression compares zlib level 9 in default and filtered modes with an original DEFLATE implementation: native-match seeds, bounded hash chains, additional run-aware and eight-byte indices, sub-length match choices, lazy initial parsing, fractional-cost dynamic programming, length-limited Huffman coding, and recursive block splitting. Streams up to 1.2 MB use chain 32 and three DP passes; larger streams use chain 16 and two passes. Matches are computed once and cached in typed arrays for every pass. Split candidates use up to roughly 384 boundaries with a minimum step of 256 tokens. Dynamic, fixed, and stored blocks compete by encoded cost. Scratch buffers are reused across stages and images. The smallest actual stream is written in a single IDAT, with PNG CRC-32 and zlib Adler-32 checksums.

Search limits depend only on input size. The program uses no clock, randomness, network, subprocesses, or external assets. Event-loop drains after every 16 evaluated refinement rows release native compression resources without selecting or budgeting work; skipped repeated rows do not advance that counter. Identical inputs produce identical output bytes.

Local validation with Node 22.23.4: the independent verification script and official kit scorer agree on **765,743** on practice against the house baseline's **420,399**, and **770,543** on the reused independent seed against **290,876**. All 16 images decode pixel-exactly with the kit checker, including RGB under zero alpha. Two practice runs were byte-identical (`diff -r`) and took **37.249 / 36.551 seconds**, with peak RSS of **314.7 / 324.2 MiB**. The independent seed took **39.015 seconds / 303.5 MiB**. The kit worktree check returned **5 passed, 0 failed** (15 skipped and 5 checked at submission). The prior pushed version scored 763,325 on practice. Test scripts, timing reports, and generated images are kept in `/tmp`, outside this repository.

Licensed under MIT.
