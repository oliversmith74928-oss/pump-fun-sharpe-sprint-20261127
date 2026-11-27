// Steady-Tape Scalper — entrypoint for the Pump.fun Sharpe Sprint.
//
// The bot trades paper SOL on a 6-hour pump.fun replay and is ranked by
// hourly Sharpe ratio, so it aims for many small, smooth wins: strict
// opening-tape entries, 0.30 SOL first buys with one 0.30 SOL add-on,
// tight 6% stop / 25% take-profit exits. See strategy.ts for the rules.
// The strategy is fully deterministic: no clock, no environment, no
// randomness, so two runs produce byte-identical action logs.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
