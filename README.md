[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/moonku-ai/png-squeeze-01-run-20261127-v2/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/moonku-ai/png-squeeze-01-run-20261127-v2/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

# png-squeeze-01-run-20261127-v2

Lossless PNG compressor that squeezes 1280x720 screenshots into the smallest
possible PNG: palette/grey/RGB/RGBA representation chosen per image, per-row
filter vectors trialled by real zlib level-6 size, and a hand-written
zopfli-style optimal-parsing deflate (with zlib level 9 as fallback).

Run locally:

```sh
MAKEFUN_INPUT_DIR=./input MAKEFUN_OUTPUT_DIR=./output node main.ts
```

It reads `/input/<id>/image.png` (or the env overrides above) and writes the
compressed PNG to `/output/<id>/image.png`.
