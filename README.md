# amba-stocks-race-bot

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/ajidasidiq/amba-stocks-race-bot/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/ajidasidiq/amba-stocks-race-bot/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A slow-regime trend bot trading the tokenized stocks NVDAX, QQQX, SPYX and TSLAX on 1-minute bars. It starts invested at target weights (NVDAX 35%, TSLAX 35%, QQQX 15%, SPYX 15%), holds each asset while its 6-hour return stays positive, exits in two tranches when the regime turns negative, re-enters in three tranches on recovery, and micro-rebalances back to target every 10 bars. One-minute moves are mostly noise against a ~42 bps round-trip cost, so it trades rarely and only on the slow multi-hour drift. Dev-window grade: +$10.21 net PnL, 49 trades, 1.01% max drawdown — ahead of every kit baseline (buy-and-hold +$1.96, momentum -$36.40, ema-cross -$64.77).

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
