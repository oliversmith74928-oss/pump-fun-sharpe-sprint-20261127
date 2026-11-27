// Steady-Tape Scalper — entrypoint for the Pump.fun Sharpe Sprint.
//
// The bot trades paper SOL on a 6-hour pump.fun replay and is ranked by
// hourly Sharpe ratio, so it aims for many small, smooth wins: strict
// opening-tape entries, 0.30 SOL first buys with one 0.30 SOL add-on,
// a tight 6% stop, a 25% take-profit and a trailing stop armed at +15%.
// See strategy.ts for the full rules, the tuning history and the
// determinism argument.
//
// The strategy is fully deterministic: no clock, no environment, no
// randomness, so two runs produce byte-identical action logs. Before
// the bot starts, `assertSaneParams` checks the shipped settings
// against the invariants the strategy relies on (the stake splits
// exactly into first buy plus add-on, the take-profit sits above the
// stop-loss, the exposure cap covers a full stake, and so on). If a
// future edit broke one of those invariants the bot would refuse to
// start here, loudly, instead of trading a nonsense configuration
// into the grading window.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS, type Params } from './strategy.ts';

/**
 * Refuse a parameter set that contradicts the strategy's own rules.
 * Every check below is an invariant the code in strategy.ts assumes:
 * break one and the bot's behaviour stops matching its documentation.
 * The shipped DEFAULT_PARAMS pass all of them.
 */
function assertSaneParams(p: Params): void {
  const fail = (why: string): never => {
    throw new Error(`Steady-Tape Scalper: refusing insane params: ${why}`);
  };
  // The stake splits exactly into first buy plus add-on: no SOL is left
  // unaccounted for, and no position can ever exceed its stake.
  if (Math.abs(p.firstSol + p.addSol - p.stakeSol) > 1e-9) {
    fail(`firstSol (${p.firstSol}) + addSol (${p.addSol}) != stakeSol (${p.stakeSol})`);
  }
  // Exits must be ordered: the take-profit sits above the stop-loss, and
  // the trailing stop arms above zero so it can only fire on a winner.
  if (p.tp <= p.stopLoss) fail(`tp (${p.tp}) must sit above stopLoss (${p.stopLoss})`);
  if (p.trailArm <= 0) fail(`trailArm (${p.trailArm}) must be positive`);
  if (p.trail <= 0 || p.trail >= 1) fail(`trail (${p.trail}) must lie in (0, 1)`);
  if (p.stopLoss <= 0 || p.stopLoss >= 1) fail(`stopLoss (${p.stopLoss}) must lie in (0, 1)`);
  // Windows and limits must be usable: positive windows, a hold limit a
  // trade can actually reach, at least one entry per curve.
  if (p.window <= 0) fail(`window (${p.window}) must be positive`);
  if (p.fadeWindow <= 0) fail(`fadeWindow (${p.fadeWindow}) must be positive`);
  if (p.maxHold <= 0) fail(`maxHold (${p.maxHold}) must be positive`);
  if (p.maxEntries < 1) fail(`maxEntries (${p.maxEntries}) must be at least 1`);
  if (p.minAge > p.maxAge) fail(`minAge (${p.minAge}) must not exceed maxAge (${p.maxAge})`);
  // The book must be able to hold at least one full position, and a buy
  // must be big enough to be worth its fees.
  if (p.maxMain < 1) fail(`maxMain (${p.maxMain}) must be at least 1`);
  if (p.maxExposureSol < p.stakeSol) {
    fail(`maxExposureSol (${p.maxExposureSol}) must cover one stake (${p.stakeSol})`);
  }
  if (p.minBuySol <= 0) fail(`minBuySol (${p.minBuySol}) must be positive`);
  if (p.minBuySol > p.firstSol) {
    fail(`minBuySol (${p.minBuySol}) must not exceed firstSol (${p.firstSol})`);
  }
  // Slippage is basis points: a buy that tolerates more than 100% slip
  // is not a limit at all.
  if (p.buySlipBps <= 0 || p.buySlipBps > 10_000) {
    fail(`buySlipBps (${p.buySlipBps}) must lie in (0, 10000]`);
  }
  // Entry-shape bounds must be ordered and inside their natural ranges.
  if (p.minPriceUp > p.maxPriceUp) {
    fail(`minPriceUp (${p.minPriceUp}) must not exceed maxPriceUp (${p.maxPriceUp})`);
  }
  if (p.nearHigh <= 0 || p.nearHigh > 1) fail(`nearHigh (${p.nearHigh}) must lie in (0, 1]`);
  if (p.maxBuyerShare <= 0 || p.maxBuyerShare > 1) {
    fail(`maxBuyerShare (${p.maxBuyerShare}) must lie in (0, 1]`);
  }
  if (p.minRqSol > p.maxRqSol) {
    fail(`minRqSol (${p.minRqSol}) must not exceed maxRqSol (${p.maxRqSol})`);
  }
  if (p.maxSellRatio < 0 || p.maxSellRatio > 1) {
    fail(`maxSellRatio (${p.maxSellRatio}) must lie in [0, 1]`);
  }
  if (p.maxBigSellRq < 0 || p.maxBigSellRq > 1) {
    fail(`maxBigSellRq (${p.maxBigSellRq}) must lie in [0, 1]`);
  }
  if (p.cooldown < 0) fail(`cooldown (${p.cooldown}) must not be negative`);
  if (p.staleSlots <= 0) fail(`staleSlots (${p.staleSlots}) must be positive`);
}

/** Build the bot on the tuned defaults, after the sanity check passes. */
function buildBot(): ReturnType<typeof createStrategy> {
  assertSaneParams(DEFAULT_PARAMS);
  return createStrategy(DEFAULT_PARAMS);
}

// `main` exists as its own function (rather than a bare top-level await)
// so the startup path — params check, then bot construction, then the
// replay loop — reads as one sequence, and so a future harness could
// import and drive it without running the loop on import.
async function main(): Promise<void> {
  await runBot(buildBot());
}

await main();
