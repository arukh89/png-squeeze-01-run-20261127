# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/arukh89/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/arukh89/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Lossless PNG squeezer for screenshots: every exact colour form (palette orderings, grey, RGB, RGBA, tRNS-keyed) is screened across PNG filter choices, per-row filters are brute-forced for the best forms, and the winner is written with the smallest stream found between tuned zlib configurations and an optimal-parsing deflate. Deterministic, no dependencies beyond Node's built-ins.

## Run it

```sh
node main.ts
```

`main.ts` reads `/input/<id>/image.png` (or `$MAKEFUN_INPUT_DIR/<id>/image.png`) and writes `/output/<id>/image.png` (or `$MAKEFUN_OUTPUT_DIR/<id>/image.png`).

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
