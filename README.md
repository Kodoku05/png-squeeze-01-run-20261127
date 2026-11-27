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

The encoder preserves all four channels, including RGB under zero alpha. It considers frequency and luminance palettes, greyscale, RGB, alpha channels, and exact transparency keys. It screens all five fixed filters, minimum signed residuals, and distinct byte pairs at zlib level 2, then checks the leading candidates at level 6. The leading forms receive a sequential five-way filter search with a 16 KiB dictionary and inexpensive raw-DEFLATE trials.

Final compression compares zlib level 9 in default and filtered modes with an original DEFLATE implementation: native-match seeds, short bounded hash chains, additional run-aware and eight-byte indices, sub-length match choices, lazy initial parsing, two dynamic-programming passes with fractional entropy costs, length-limited Huffman coding, and recursive block splitting. Dynamic, fixed, and stored blocks compete by encoded cost. Scratch buffers are reused across stages and images. The smallest actual stream is written in a single IDAT, with PNG CRC-32 and zlib Adler-32 checksums.

Search limits depend only on input size. The program uses no clock, randomness, network, subprocesses, or external assets. Event-loop drains release native compression resources without selecting or budgeting work. Identical inputs produce identical output bytes.

Local validation with Node 22.23.4: official kit scores of **763,325** on practice against the house baseline's **420,399**, and **767,042** on the reused independent seed against **290,876**. All 16 images decode pixel-exactly with the kit checker. Two final practice runs were byte-identical (`diff -r`) and took **35.841 / 36.243 seconds**, with **317.4 MiB maximum peak RSS**. The independent seed took **32.684 seconds / 312.4 MiB**. The unrounded scale formula gives 763,332 and 767,048 respectively; the kit rounds target bytes to integers. The prior version scored 761,461 / 770,944 in 46.569 / 53.198 seconds, so this version favors runtime headroom while increasing the practice score. Test scripts, profiles, and generated images are kept in `/tmp`, outside this repository.

Licensed under MIT.
