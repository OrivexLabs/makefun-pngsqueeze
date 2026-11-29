# makefun-pngsqueeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/OrivexLabs/makefun-pngsqueeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/OrivexLabs/makefun-pngsqueeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Lossless PNG squeezer for make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty ($100 in USDC). One program, `main.ts`, re-encodes each 1280×720 RGBA screenshot as a PNG in as few bytes as possible — every pixel's RGBA decodes exactly, including fully transparent pixels' colours.

## How it works

Per image it:

1. Decodes the input PNG to RGBA (own decoder: colour types 0/2/3/4/6, bit depth 8).
2. Analyses the pixels: all-opaque? all-grey? at most 256 distinct colours? one fully-transparent value no opaque pixel shares?
3. Builds every lossless form that can hold the image — palette (colour type 3, two entry orders: by count and by luminance, transparent entries first so tRNS stays short), grey (type 0) / grey+alpha (type 4), RGB (type 2) / RGBA (type 6), and grey/RGB with a tRNS key instead of an alpha channel.
4. Tries filter assignments per row for each form — every fixed filter, the minimum-signed-sum heuristic, the fewest-distinct-byte-pairs heuristic, and brute force (each row's filter picked by actually deflating that row against the previous 32 KiB) — screens them all with zlib level 6, keeps the best few, and re-compresses those at zlib level 9 to pick the final winner.
5. Writes the PNG with only IHDR, PLTE, tRNS, IDAT and IEND chunks, bit depth 8, no interlace. Any image it fails to improve falls back to copying the input file, so the instance stays answered.

Deterministic: fixed work per image, no clock, no environment reads beyond the input/output directory variables. Runs on Node 22 with built-ins only, no installs.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `$MAKEFUN_INPUT_DIR` (default `/input`), writes `$MAKEFUN_OUTPUT_DIR/<id>/image.png` (default `/output`).

## Practice results

On the kit's practice set (8 screenshots, themes flat / rich / transparent / grey):

| instance | theme | stored | scale | mine | points |
|----------|-------|--------|-------|------|--------|
| i001 | flat | 3,687,468 | 13,547 | 12,496 | 718.37 |
| i002 | rich | 3,687,468 | 55,063 | 52,273 | 700.44 |
| i003 | alpha | 3,687,468 | 107,892 | 108,081 | 665.50 |
| i004 | grey | 3,687,468 | 110,521 | 106,162 | 692.96 |
| i005 | flat | 3,687,468 | 18,669 | 16,552 | 742.25 |
| i006 | rich | 3,687,468 | 185,295 | 178,730 | 690.29 |
| i007 | alpha | 3,687,468 | 64,285 | 60,890 | 701.87 |
| i008 | grey | 3,687,468 | 26,807 | 24,900 | 714.08 |

Total score **703,220** (house baseline fixed-paeth: 420,399; scale = 666,667). All 8 instances exact, all answered. Runtime ~20 s for the set of 8 on one CPU, inside the 60 s wall. `grade-local` (kit CLI, process driver) reproduces the score and confirms the two runs are byte-for-byte identical.

---

<sub>Entered on [make.fun](https://make.fun/?ref=silver-beacon-98-6815&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
