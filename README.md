# Lantern Paper Sprint — Pump.fun Paper-Trading Bot

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/yuanyantao214-maker/pump-paper-sprint-bot/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/yuanyantao214-maker/pump-paper-sprint-bot/reward.svg)

My entry for [Pump.fun 6H Paper Sprint (Dec 16): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911).

A deterministic, defensive momentum bot for make.fun's `pumpfun-replay`
template (`pumpfun-forward-6h`, 10 SOL paper capital, ranked by net PnL).
Paper money only; no real funds are traded.

## Strategy

Most fresh pump.fun curves bleed to zero and curve fees run ~1.25% per side,
so the bot trades small and picky:

- **Entry filters** — curve at least 300 slots old, real SOL reserve between
  5 and 80 SOL, net inflow of at least 2.5 SOL over a 40-slot window from at
  least 8 distinct buyers, buys at least 70% of window volume, no single
  buyer above 45% of buy volume, price up 5–80% over the window and within
  7% of its window high.
- **Sizing** — 0.03 SOL first buy, pyramiding +0.02 SOL only into strength
  (position up at least 5% vs cost, price not below the last add, net flow
  still positive), at most 0.07 SOL per coin, 4 main positions, total
  exposure capped at 0.7 SOL of the 10 SOL capital. Never averages down.
- **Exits** — whole-position sell on the first of: take profit +25%, stop
  loss −12%, trailing stop (arms at +12%, exits on a 6% drop from peak, so a
  trailed exit still clears round-trip fees), reserve-relative net-outflow
  fade over 20 slots, or a 800-slot time stop. Buys carry a tight 4%
  slippage cap so a signal that ran away during the 2-slot latency is
  refused instead of chased. No new buys near the window end; everything is
  flattened before it.
- **Guardrail probes** — tiny 0.011 SOL round trips on liquid, actively
  traded curves keep the run above the 20-coin round-trip minimum if
  momentum entries are scarce.

Deterministic by construction: no clock, no randomness, iteration only over
insertion-ordered maps fed by the batch stream, so two executions produce
byte-identical action logs.

## Layout

- `main.ts` — entry point the grader runs (`node /bot/main.ts`).
- `strategy.ts` — the strategy and its parameters.
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.
- `LICENSE` — MIT.

## Local grading

With the official kit:

```sh
node cli/makefun.mjs grade-local --kit <kit dir> --bot <this repo> --driver process
```
