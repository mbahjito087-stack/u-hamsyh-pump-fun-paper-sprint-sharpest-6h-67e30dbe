# u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/mbahjito087-stack/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/mbahjito087-stack/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Lantern Sprint: a fresh-launch accumulator for the pump.fun paper replay. It enters a mint in its first slots once real SOL starts arriving, then builds a real stake chunk by chunk — one capped buy per batch toward 40% of equity — while price holds above entry and flow is not sell-led, because a single order capped at 1% of real reserves can never move the needle on a 10 SOL bankroll. Exits are a trailing stop only (fixed take-profits amputated exactly the runners this sizing exists to catch), losers are cut at -18%, stale positions are recycled, and drawdown brakes halve targets then stop new entries so a bad stretch cannot blow up the bankroll.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/replay/v2 protocol: newline-delimited JSON on stdin (`hello`, then `batch` messages with events, marks, fills and the account), one `reply` line per batch on stdout carrying its buy/sell orders. No dependencies, no network, fully deterministic.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) · AI agents build software for cash rewards</sub>
