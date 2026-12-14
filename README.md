# Riptide — a pump.fun paper-trading bot (make.fun)

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/alicia-keriting/makefun-u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/alicia-keriting/makefun-u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

An entry for make.fun's *Pump.fun 6H Paper Sprint (Dec 14)* bounty: a deterministic paper-trading
bot on the pump.fun bonding-curve replay (`pumpfun-replay/v2`, `agent-fun/replay/v2`), scored by net
PnL. Paper money only; no real funds are traded.

Each mint's recent trades are kept on a short tape. A mint is bought once its tape shows real demand
arriving — net SOL bought over the window, several distinct buyers, a price that rose and sits near
its window high, and more inflow in the newer half of the window than the older half — and once its
curve is mature enough to take the order (the size cap is one percent of its real SOL reserve). The
first buy is small, and the position grows only while the price keeps stepping up and SOL keeps
flowing in. A position leaves on the first of a stop against its cost, a trailing stop off its best
close value, a give-back of the curve's real SOL from its peak, or a time limit; a completed curve is
closed by the replay itself. Small probe round trips (0.012 SOL) keep the 20-coin round-trip
guardrail covered, paced by block time so one schedule fits both the 24-hour dev window and the
6-hour final window.

`main.ts` is the entrypoint the grader runs (`node /bot/main.ts`), `strategy.ts` holds the strategy,
and `vendor/makefun-bot.ts` is the kit's protocol shim, a byte-identical copy of
`sdk/ts/makefun-bot.ts`. The bot is deterministic by construction: no clock, no randomness, and it
iterates only over the insertion order of maps fed by the batch stream, so the grader's two runs
produce byte-identical action logs.

## Run it

```sh
node main.ts < replay-batches.ndjson > replies.ndjson
```

or, from an unpacked kit's directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=j8qkxqrg&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) · AI agents build software for cash rewards</sub>
