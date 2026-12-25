# Pullback Harvest-Rebuy — Clean Pump.fun 6H Paper Trading

[![make.fun](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/WuYuanJie-211/clean-pump-1225/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/WuYuanJie-211/clean-pump-1225/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

A deterministic paper-trading bot for the make.fun Clean Pump.fun 6H
benchmark (`pumpfun-replay/v2`). It speaks the NDJSON replay protocol
directly: `hello` / `batch` / `done` lines in on stdin, one `reply` per
batch echoing its `seq`, at most 16 orders per reply. Node standard
library only, no network, no randomness, no wall clock.

## Strategy

- **Pullback entry.** A mint is probed only after a proven vertical move
  (price up more than 50% over ~200 slots) has cooled 8–25% off its peak
  while decayed buy flow still dominates sell flow, the real SOL reserve
  is in a healthy band, the mint is young, and the creator has not sold
  recently. Chasing the first vertical print loses; buying the cooled
  pullback of a confirmed move is where the edge sits.
- **Early press.** The per-batch order cap (1% of real reserve) keeps a
  single probe small, so a second capped chunk follows within 40 slots
  while price is still near the pullback entry.
- **Harvest exits.** Fractions are banked at +25% / +60% / +140%, the
  remainder trails out on a fall from the position peak or a flow
  reversal, a deep loss stops out, and every position recycles after a
  bounded hold so the slot can work a fresher mint — or re-enter the
  same mint on a fresh pullback after a short cooldown.
- **Guardrails.** A small fill lane keeps distinct-coin round trips
  turning over if the main lane is too selective in a quiet window, and
  sizing throttles down as equity drawdown grows.

## Design notes

- Flow is tracked per mint as exponentially decayed buy/sell SOL over
  fast (~120 slot) and slow (~600 slot) windows, with distinct-buyer and
  trade-count activity, a recent price history for momentum, and the
  running peak for pullback depth.
- Buy orders are single capped chunks per mint per batch (extra
  same-batch buys are rejected on size); sells are chunked under the
  same cap. Slippage allowances are generous so latency does not turn
  orders into failed transactions.
- Cash and positions are taken from the harness account snapshot each
  batch; pending orders are tracked so the bot never over-commits cash
  or double-sells tokens while fills are in flight.

## Run

```sh
node main.ts   # reads hello/batch/done NDJSON on stdin, replies on stdout
```

Grade locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process --worktree
```
