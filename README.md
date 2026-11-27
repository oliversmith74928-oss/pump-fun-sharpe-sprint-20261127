# Steady-Tape Scalper — Pump.fun Sharpe Sprint

[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/oliversmith74928-oss/pump-fun-sharpe-sprint-20261127/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/oliversmith74928-oss/pump-fun-sharpe-sprint-20261127/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A paper-trading bot for the [Pump.fun Sharpe Sprint](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) — ranked by **hourly Sharpe ratio** on a 6-hour pump.fun forward window, not by raw PnL.

## The idea

Sharpe rewards a smooth equity curve, so this bot trades for small, repeatable wins instead of moonshots:

- **Small stakes, many coins** — 0.03 SOL first buys plus one 0.03 SOL add-on into a confirmed pump; at most 5 open positions, 0.30 SOL total exposure. Diversification keeps the hourly return series tight.
- **Strict opening-tape entries** — fresh launches only (first 10 slots), clean creator, at least 6 buys from 6 distinct wallets, net inflow ≥ 0.4 SOL that is still accelerating, price up but not run away, sitting within 3% of its window high.
- **Tight exits** — 6% stop-loss, 12% take-profit, trailing stop armed at +10%, 25-slot hold limit, plus creator-sold / crowd-left / stale exits. Every exit sells the whole position.
- **Fees priced in** — every exit decision uses the close value net of the 1.25% curve fee and one transaction fee.

## Layout

- `main.ts` — entrypoint (`node main.ts`, Node 22)
- `strategy.ts` — the strategy: entry signal, exits, sizing, tape bookkeeping
- `vendor/makefun-bot.ts` — the kit SDK, byte-identical, unmodified

Built with the [make.fun](https://make.fun) kit. Deterministic: two runs produce byte-identical action logs.
