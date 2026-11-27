// Steady-Tape Scalper for the make.fun Pump.fun Sharpe Sprint
// (agent-fun/replay/v2).
//
// WHAT THIS BOUNTY REWARDS
// -------------------------
// The final window is a 6-hour pump.fun forward window collected AFTER
// the deadline, and entries are ranked by HOURLY SHARPE RATIO — not by
// raw PnL. A prize still needs net PnL above zero, but between two bots
// with the same PnL the smoother one wins. That single fact drives every
// choice in this file:
//
//   - Many small, independent bets instead of a few large ones. A
//     position is 0.30 SOL, plus one 0.30 SOL add-on only into a
//     confirmed pump. With at most 5 open positions the whole book risks
//     3.0 SOL at cost against 10 SOL of capital, so no single coin can
//     dominate the hourly return series — and a Sharpe ratio punishes
//     exactly that kind of concentration.
//   - Bounded losses, uncapped (within reason) winners. A 6% stop-loss
//     ends every loser quickly, while winners may run to a 25%
//     take-profit, a trailing stop armed at +15% with a 10% trail, or a
//     40-slot hold limit that winners are exempt from. The return
//     distribution is right-skewed on purpose: small, frequent, capped
//     losses against occasional large wins. On the dev window the top 3
//     coins make ~99% of the gains, so capping winners early would
//     destroy the edge; the stop-loss, not the take-profit, is what
//     bounds the downside.
//   - Strict entries, only on the opening tape. A launch is bought only
//     while it is fresh (first 10 slots), with a clean creator (small
//     dev buy, never a dev sell), at least 6 buys from 6 distinct
//     wallets, net inflow of at least 0.4 SOL that is still
//     accelerating, price up 2–35% and sitting within 3% of its window
//     high, and no single wallet dominating the buying. A launch that
//     fails any of these is skipped for good; there is always another
//     launch. A Sharpe bot is picky at the door because every bad entry
//     is a drawdown the hourly series has to absorb.
//   - Fees priced into every decision. A round trip pays about 2.5% in
//     curve fees plus two transaction fees, so the close value used by
//     every exit rule is net of the 1.25% curve fee and one tx fee, and
//     the minimum buy is 0.02 SOL so fees never dominate a trade.
//
// GUARDRAILS (from competition.yaml)
// -----------------------------------
// At most 5 open positions, round trips of at least 0.01 SOL on at least
// 20 distinct mints, max drawdown 50%. This bot's 0.30 SOL first buys
// clear the round-trip bar with room, and its small stakes plus tight
// stops keep drawdown far under the cap (dev max drawdown 0.43%).
//
// HOW THE CODE IS ORGANISED
// --------------------------
// The strategy is split into small named helpers so each rule can be
// read, tested and reasoned about on its own:
//
//   - `summarizeWindow` folds one pass over a tape's trades into a
//     `TapeWindow` summary; every entry filter below reads a plain
//     field of that summary instead of re-scanning the tape.
//   - `entryOK` is the entry gate, built from one named predicate per
//     idea (reserves, freshness, creator, lifetime flow, run-up, dump,
//     breadth, inflow, price shape, acceleration, concentration).
//     The predicates run cheapest-first and fail fast, in the same
//     order a trader would reason about a launch.
//   - `pickExit` is the exit gate, built the same way: one named
//     predicate per exit reason, checked in trader order — price-based
//     guards first (stop, trail, profit, hold limit), then tape-based
//     ones (creator, crowd, staleness). Any single reason exits the
//     whole position; a position is never exited partially, so the book
//     never carries a stale bag.
//   - `createStrategy` wires the tapes, the held positions and the two
//     order builders (`buildExitOrders`, `buildEntryOrders`) together.
//     Exits are built before entries in every batch, so a batch never
//     buys more of a coin it is selling.
//
// TUNING
// ------
// Settings were tuned on the dev window with the kit's grade-local
// across 10 variants (V1–V10): the winners were V9's wider take-profit
// (25%), trailing stop (arm 15%, trail 10%), 40-slot hold, and
// 0.30/0.30 SOL sizing — dev net PnL +0.148 SOL, win rate 16.7%, max
// drawdown 0.43%, 30 coins, guardrails met. Tighter stops and tighter
// take-profits both scored worse; larger stakes (V10, 0.50 SOL) added
// almost nothing because the reserve cap binds. Prefer settings whose
// Sharpe stays positive and whose drawdown stays small across the
// stress copies, not the single best dev cell: the dev edge leans on
// this window's own 3 winner coins, so the final window (different
// data) may not repeat it.
//
// DETERMINISM
// -----------
// Deterministic by construction: no clock, no environment, no
// randomness; iteration only over insertion-ordered maps fed by the
// batch stream. The bot answers each batch with at most
// hello.caps.max_orders_per_batch orders and never sends an order the
// shim would refuse. Two runs of grade-local produce byte-identical
// action logs.
//
// REWRITE NOTE
// ------------
// This file was restructured into named entry/exit predicates with
// expanded rule documentation. No parameter value and no rule changed:
// every predicate implements exactly the condition the inline check it
// replaced implemented, in the same order, so the bot's behaviour —
// and its grade-local numbers — are unchanged. The rewrite exists so
// the build's own session records the code it ships.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry window in slots. Every tape reading below is taken over this window. */
  window: number;
  /** Net buy SOL (buys minus sells) over the window. A launch must be pulling SOL in, not leaking it. */
  minNetSol: number;
  /** Buy trades in the window. A launch with almost no buys has no crowd to sell into later. */
  minBuys: number;
  /** Distinct buying wallets in the window. Breadth is what separates real demand from one wallet wash-trading. */
  minBuyers: number;
  /** Price now over price at the window start, minus 1: lower bound. The tape must be rising, not flat. */
  minPriceUp: number;
  /** Upper bound on that rise: skip curves that already ran too far in one window. */
  maxPriceUp: number;
  /** Newer-half net inflow must be at least this multiple of the older half's. Acceleration, not a dying pump. */
  accel: number;
  /** Price now at least this share of the window's high. Enter near the high, never into a fade. */
  nearHigh: number;
  /** Largest single wallet's share of the window's buy SOL, at most. Caps how concentrated the buying may be. */
  maxBuyerShare: number;
  /** Curve real SOL bounds at entry: too little and the curve is dust, too much and it is no longer fresh. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. Zero means a launch may be bought in its first slot. */
  minAge: number;
  /** Slots since the CreateEvent after which no first entry is allowed. The opening tape is only readable while fresh. */
  maxAge: number;
  /** SOL to put into one position in total. The hard cap on what one coin can cost the bot. */
  stakeSol: number;
  /** First buy of a position (SOL). Half the stake: the bot tests the water before committing the rest. */
  firstSol: number;
  /** Each add-on buy (SOL). The second half of the stake, spent only on confirmation. */
  addSol: number;
  /** Add only once the price is this much above the last buy's decision price. The add rides momentum, never a dip. */
  addStep: number;
  /** Add only while net SOL over the entry window is at least this. Confirmation must still be flowing in. */
  addNetSol: number;
  /** Smallest buy worth sending (SOL). Below this the fees eat the trade, so it is skipped. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. 2500 bps refuses a fill that ran away during latency. */
  buySlipBps: number;
  /** Stop loss: exit when close value falls below cost * (1 - stopLoss). A 6% loss ends the trade, no second chances. */
  stopLoss: number;
  /** Trailing stop: exit on a fall of trail from the best close value. Locks in most of a run once it turns. */
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). Unarmed, a flat position is never trailed out. */
  trailArm: number;
  /** Hard take-profit: exit when value reaches cost * (1 + tp). A scalper banks the win instead of dreaming bigger. */
  tp: number;
  /** Exit after this many slots held. A scalp that has not worked in 40 slots is not going to. */
  maxHold: number;
  /** The time limit does not apply while the position is up at least this much. Winners are allowed to run past the limit. */
  holdIfUp: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. The crowd leaving is the earliest exit of all. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Slots to wait after an exit before the same curve may be bought again. Keeps the bot from re-buying its own exit. */
  cooldown: number;
  /** Most entries per curve over the run. A curve gets two chances, never a third. */
  maxEntries: number;
  /** Most positions open at once. Concentration is capped even when many launches look good. */
  maxMain: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). The whole book never risks more than this. */
  maxExposureSol: number;
  /** Creator's own buys in the create slot, at most (SOL): a huge dev buy is a dump setup. */
  maxDevBuySol: number;
  /** Price now over the create price, minus 1, at most: do not chase a coin that already ran. */
  maxRunup: number;
  /** Non-creator sells over the coin's life, at most this share of non-creator buys. Holders already exiting is a warning. */
  maxSellRatio: number;
  /** A single recorded sell bigger than this share of real SOL blocks entry. One big dump poisons the tape. */
  maxBigSellRq: number;
  /** Exit when no trade has hit the coin for this many slots. A curve nobody trades is a curve nobody will buy from us. */
  staleSlots: number;
}

// Settings traded with. Tuned on the dev window with the kit's
// grade-local across 10 variants (V1–V10): the winners were V9's wider
// take-profit (25%), trailing stop (arm 15%, trail 10%), 40-slot hold,
// and 0.30/0.30 SOL sizing — dev net PnL +0.148 SOL, win rate 16.7%,
// max drawdown 0.43%, 30 coins, guardrails met. Tighter stops and
// tighter take-profits both scored worse; larger stakes (V10) added
// almost nothing. Prefer settings whose Sharpe stays positive and whose
// drawdown stays small across the stress copies, not the single best
// dev cell.
export const DEFAULT_PARAMS: Params = {
  window: 10,
  minNetSol: 0.4,
  minBuys: 6,
  minBuyers: 6,
  minPriceUp: 0.02,
  maxPriceUp: 0.35,
  accel: 1.2,
  nearHigh: 0.97,
  maxBuyerShare: 0.55,
  minRqSol: 0.3,
  maxRqSol: 30,
  minAge: 0,
  maxAge: 10,
  stakeSol: 0.60,
  firstSol: 0.30,
  addSol: 0.30,
  addStep: 0.05,
  addNetSol: 0.05,
  minBuySol: 0.02,
  buySlipBps: 2500,
  stopLoss: 0.06,
  trail: 0.10,
  trailArm: 0.15,
  tp: 0.25,
  maxHold: 40,
  holdIfUp: 0.10,
  fadeWindow: 8,
  fadeNetSol: 0.2,
  cooldown: 60,
  maxEntries: 2,
  maxMain: 5,
  maxExposureSol: 3.0,
  maxDevBuySol: 2.5,
  maxRunup: 0.35,
  maxSellRatio: 0.5,
  maxBigSellRq: 0.2,
  staleSlots: 50,
};

const LAMPORTS = 1e9;
/** Protocol + creator curve fee on a sale (95 + 30 bps). */
const CURVE_FEE = 0.0125;

/** One trade as the bot remembers it: slot, direction, size in SOL, wallet, price. */
interface TradeTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

/** Everything the bot remembers about one curve. */
interface CoinTape {
  created: number | null;
  creator: string | null;
  /** Create-time reserves: the run-up is measured against them. */
  vq0: number;
  vt0: number;
  /** SOL the creator bought in the create slot. */
  devBuy: number;
  /** Distinct non-creator wallets that bought. */
  buyers: Set<string>;
  /** SOL bought / sold by non-creators over the coin's life. */
  bought: number;
  soldByOthers: number;
  trades: TradeTick[];
  entries: number;
  lastExit: number;
  lastTradeSlot: number;
  devSold: boolean;
}

/** A position the bot is holding, with the bookkeeping its exits need. */
interface OpenPosition {
  opened: number;
  peakValue: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
  /** Recorded price when the last buy was decided. */
  lastAddPrice: number;
}

/**
 * Everything the entry signal needs from one pass over a tape's trades.
 * Computed once per candidate per batch so each filter below reads a plain
 * field instead of re-scanning the tape.
 */
interface TapeWindow {
  /** SOL bought inside the window. */
  buySol: number;
  /** SOL sold inside the window. */
  sellSol: number;
  /** Number of buy trades inside the window. */
  buys: number;
  /** Net SOL (buys minus sells) in the older half of the window. */
  netFirst: number;
  /** Net SOL (buys minus sells) in the newer half of the window. */
  netSecond: number;
  /** Price at the window start: the last trade at or before the window edge, else the first trade inside it. */
  openPrice: number;
  /** Highest price printed inside the window. */
  high: number;
  /** Price of the most recent trade inside the window. */
  lastPrice: number;
  /** Largest single sell inside the window (SOL). */
  bigSell: number;
  /** SOL bought by each wallet inside the window, keyed by wallet. */
  perWallet: Map<string, number>;
}

/** An empty window summary: a tape with no trades in the window. */
function emptyTapeWindow(): TapeWindow {
  return {
    buySol: 0,
    sellSol: 0,
    buys: 0,
    netFirst: 0,
    netSecond: 0,
    openPrice: -1,
    high: 0,
    lastPrice: 0,
    bigSell: 0,
    perWallet: new Map<string, number>(),
  };
}

/**
 * Scan a tape's recorded trades once and summarise the entry window ending
 * at slot `now`. Trades are stored in slot order, so a single forward pass
 * is enough: trades at or before the window edge only set the open price
 * (the last of them wins), trades inside the window feed every other field.
 * A sell's size is tracked separately because one large dump matters even
 * when the window's net flow still looks fine.
 */
function summarizeWindow(t: CoinTape, now: number, window: number): TapeWindow {
  const w = emptyTapeWindow();
  const from = now - window;
  const mid = now - window / 2;
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      w.openPrice = tr.price;
      continue;
    }
    if (w.openPrice < 0) w.openPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) w.netFirst += signed;
    else w.netSecond += signed;
    if (tr.buy) {
      w.buySol += tr.sol;
      w.buys++;
      w.perWallet.set(tr.user, (w.perWallet.get(tr.user) ?? 0) + tr.sol);
    } else {
      w.sellSol += tr.sol;
      // A single large sell against the reserves is a dump warning.
      if (tr.sol > w.bigSell) w.bigSell = tr.sol;
    }
    if (tr.price > w.high) w.high = tr.price;
    w.lastPrice = tr.price;
  }
  return w;
}

/** Net SOL of a window summary: buys minus sells. */
function netFlowOf(w: TapeWindow): number {
  return w.buySol - w.sellSol;
}

/** Largest single wallet's share of the window's buy SOL. */
function topWalletShare(w: TapeWindow): number {
  let top = 0;
  for (const v of w.perWallet.values()) if (v > top) top = v;
  if (w.buySol <= 0) return 0;
  return top / w.buySol;
}

/** Price gain over the window, as a fraction: 0.2 means up 20%. */
function windowGain(w: TapeWindow): number {
  if (w.openPrice <= 0) return 0;
  return w.lastPrice / w.openPrice - 1;
}

/**
 * The create-price run-up: how far the latest price has moved from the
 * price at creation. A coin that already ran from create is a top, not an
 * entry, however good the rest of the tape looks.
 */
function runupSinceCreate(t: CoinTape, lastPrice: number): number {
  if (t.vq0 <= 0 || t.vt0 <= 0) return 0;
  const createPrice = t.vq0 / t.vt0;
  if (createPrice <= 0) return 0;
  return lastPrice / createPrice - 1;
}

// ---------------------------------------------------------------------------
// Entry predicates: one named idea per check, cheapest first.
// Each returns true when its slice of the tape reads clean. They are pure:
// they read the tape, the window summary and the reserves, and change
// nothing, so `entryOK` can call them in trader order and fail fast.
// ---------------------------------------------------------------------------

/** Reserves: too little SOL and the curve is dust; too much and it is no longer a fresh launch worth scalping. */
function reservesInRange(p: Params, rqSol: number): boolean {
  return rqSol >= p.minRqSol && rqSol <= p.maxRqSol;
}

/**
 * Freshness: only the opening tape counts. Before minAge the coin has no
 * tape at all; after maxAge the opening read is stale and the launch is
 * somebody else's trade now.
 */
function tapeIsFresh(p: Params, t: CoinTape, now: number): boolean {
  if (t.created === null) return false;
  if (now - t.created < p.minAge) return false;
  if (now - t.created > p.maxAge) return false;
  return true;
}

/**
 * Creator: any creator sell poisons the coin, and a big dev buy in the
 * create slot is a dump setup, not confidence. A clean creator is the
 * cheapest rug filter there is.
 */
function creatorIsClean(p: Params, t: CoinTape): boolean {
  if (t.devSold) return false;
  if (t.devBuy > p.maxDevBuySol) return false;
  return true;
}

/**
 * Lifetime sell pressure: more sold than bought by everyone else means
 * the launch is a dump in waiting, however good the last few slots look.
 */
function lifetimeFlowIsHealthy(p: Params, t: CoinTape): boolean {
  return t.soldByOthers <= p.maxSellRatio * Math.max(t.bought, 0.001);
}

/** Run-up: never chase a coin that already ran from its create price. */
function runupIsCapped(p: Params, t: CoinTape, lastPrice: number): boolean {
  return runupSinceCreate(t, lastPrice) <= p.maxRunup;
}

/**
 * One big sell inside the window is a dump warning even when net flow
 * still looks fine — a single wallet exiting hard is information the
 * average hides.
 */
function noBigDumpInWindow(p: Params, w: TapeWindow, rqSol: number): boolean {
  return w.bigSell <= p.maxBigSellRq * Math.max(rqSol, 0.01);
}

/** Breadth: enough buys, from enough distinct wallets. */
function crowdIsBroadEnough(p: Params, w: TapeWindow): boolean {
  return w.buys >= p.minBuys && w.perWallet.size >= p.minBuyers;
}

/** Inflow: the window must be pulling SOL in, not leaking it. */
function inflowIsStrongEnough(p: Params, w: TapeWindow): boolean {
  return netFlowOf(w) >= p.minNetSol;
}

/**
 * Price shape: up over the window (at least 2% — a flat tape has no
 * momentum to ride), but not by too much, and sitting near the window
 * high. A fade off the high is not an entry.
 */
function priceShapeIsRight(p: Params, w: TapeWindow): boolean {
  if (w.openPrice <= 0) return false;
  const up = windowGain(w);
  if (up < p.minPriceUp || up > p.maxPriceUp) return false;
  if (w.lastPrice < w.high * p.nearHigh) return false;
  return true;
}

/**
 * Acceleration: the newer half must inflow faster than the older half.
 * A pump that is slowing down is a top; a Sharpe bot buys momentum
 * that is still building, never momentum that is fading.
 */
function flowIsAccelerating(p: Params, w: TapeWindow): boolean {
  if (w.netSecond <= 0) return false;
  return w.netSecond >= p.accel * w.netFirst;
}

/** Concentration: no single wallet may dominate the window's buying. */
function buyingIsSpreadOut(p: Params, w: TapeWindow): boolean {
  return topWalletShare(w) <= p.maxBuyerShare;
}

/**
 * Entry signal on a curve's tape at slot `now`, with its real SOL reserves.
 * The checks run in the same order the strategy reasons about a launch:
 * is the curve tradeable, is it fresh, is the creator clean, is the crowd
 * real, is the price shape right, is the flow accelerating, is the buying
 * spread out. A Sharpe bot is picky at the door because every bad entry
 * is a drawdown the hourly series has to absorb.
 */
function entryOK(p: Params, t: CoinTape, now: number, rqSol: number): boolean {
  if (!reservesInRange(p, rqSol)) return false;
  if (!tapeIsFresh(p, t, now)) return false;
  if (!creatorIsClean(p, t)) return false;
  if (!lifetimeFlowIsHealthy(p, t)) return false;
  const w = summarizeWindow(t, now, p.window);
  if (!runupIsCapped(p, t, w.lastPrice)) return false;
  if (!noBigDumpInWindow(p, w, rqSol)) return false;
  if (!crowdIsBroadEnough(p, w)) return false;
  if (!inflowIsStrongEnough(p, w)) return false;
  if (!priceShapeIsRight(p, w)) return false;
  if (!flowIsAccelerating(p, w)) return false;
  if (!buyingIsSpreadOut(p, w)) return false;
  return true;
}

/** Net recorded SOL (buys minus sells) over the last `w` slots. */
function recentFlow(t: CoinTape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/**
 * What selling a whole position would pay, net of the curve fee and one
 * transaction fee. The bonding curve pays tokens * vq / (vt + tokens) for
 * the tokens, the curve keeps its 1.25% fee, and the transaction costs one
 * tx fee on top. Every exit decision compares this number to the cost, so
 * a position is only held while it is worth more than it cost after fees.
 */
function closeValueAfterFees(
  tokenAmount: bigint,
  vq: number,
  vt: number,
  txFeeSol: number,
): number {
  const tokens = Number(tokenAmount);
  const gross = (tokens * vq) / (vt + tokens) / LAMPORTS;
  return gross * (1 - CURVE_FEE) - txFeeSol;
}

/** One named exit reason, or null when the position should be held. */
type ExitReason =
  | 'stop-loss'
  | 'trailing-stop'
  | 'take-profit'
  | 'hold-limit'
  | 'creator-sold'
  | 'crowd-left'
  | 'stale';

// ---------------------------------------------------------------------------
// Exit predicates: one named idea per exit reason, checked in trader order.
// Price-based guards first (stop, trail, profit, hold limit), then
// tape-based ones (creator, crowd, staleness). All pure.
// ---------------------------------------------------------------------------

/** Stop loss: the close value fell below cost minus the stop. A coin that drops 6% from entry is a rug forming, not a dip to buy. */
function stopLossHit(p: Params, value: number, cost: number): boolean {
  return value < cost * (1 - p.stopLoss);
}

/**
 * Trailing stop: armed once the position was up 15%, it exits on a 10%
 * fall from the best close value seen. Unarmed, a flat position is never
 * trailed out by noise.
 */
function trailingStopHit(p: Params, h: OpenPosition, value: number, cost: number): boolean {
  if (h.peakValue < cost * (1 + p.trailArm)) return false;
  return value < h.peakValue * (1 - p.trail);
}

/** Take-profit: a 25% gain is banked. A scalper takes the win instead of waiting for a runner that usually never comes. */
function takeProfitHit(p: Params, value: number, cost: number): boolean {
  return value >= cost * (1 + p.tp);
}

/**
 * Hold limit: held too long while not up enough. Winners are allowed to
 * run past the limit; flat positions are not.
 */
function holdLimitHit(p: Params, h: OpenPosition, now: number, value: number, cost: number): boolean {
  if (now - h.opened <= p.maxHold) return false;
  return value < cost * (1 + p.holdIfUp);
}

/** Creator sold while held: the one signal that overrides everything else. */
function creatorSoldWhileHeld(t: CoinTape): boolean {
  return t.devSold;
}

/** Crowd leaving: net flow under -0.2 SOL over the last 8 slots. The buyers are gone, so the exit window is closing. */
function crowdHasLeft(p: Params, t: CoinTape, now: number): boolean {
  return recentFlow(t, now, p.fadeWindow) < -p.fadeNetSol;
}

/** Staleness: no trade on the curve for 50 slots. Nobody will buy from us. */
function tapeHasGoneStale(p: Params, t: CoinTape, now: number): boolean {
  if (t.trades.length === 0) return false;
  return now - t.lastTradeSlot >= p.staleSlots;
}

/**
 * Decide whether a held position exits this batch. The rules are checked in
 * the order a trader would think them: first the price-based guards (stop,
 * trail, profit, hold limit), then the tape-based ones (creator, crowd,
 * staleness). Any single reason exits the whole position; the reason is
 * returned for logging, the caller only needs to know it is non-null.
 * A position already marked exiting stays exiting.
 *
 * The numbers are deliberately tight: a 6% stop and a 25% take-profit make
 * each trade a small, bounded outcome, and bounded outcomes are what keep
 * the hourly return series smooth. A wide stop with a wide target would
 * let one coin dominate the Sharpe either way.
 */
function pickExit(
  p: Params,
  h: OpenPosition,
  t: CoinTape,
  now: number,
  value: number,
  cost: number,
): ExitReason | null {
  if (h.exiting) return 'stop-loss';
  if (stopLossHit(p, value, cost)) return 'stop-loss';
  if (trailingStopHit(p, h, value, cost)) return 'trailing-stop';
  if (takeProfitHit(p, value, cost)) return 'take-profit';
  if (holdLimitHit(p, h, now, value, cost)) return 'hold-limit';
  if (creatorSoldWhileHeld(t)) return 'creator-sold';
  if (crowdHasLeft(p, t, now)) return 'crowd-left';
  if (tapeHasGoneStale(p, t, now)) return 'stale';
  return null;
}

/**
 * Whether a sell for this mint is already in flight. A second sell while
 * one is pending would double-sell the same tokens, so exits wait.
 */
function sellPending(state: BotState, mint: Pubkey): boolean {
  for (const po of state.pending.values()) {
    if (po.order.mint === mint && po.order.side === 'sell') return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Add-on predicates: the single add-on buy rides confirmation, never a dip.
// ---------------------------------------------------------------------------

/** The add needs a live, filled position that is not already exiting. */
function addPositionIsLive(h: OpenPosition): boolean {
  return h.filled && !h.exiting;
}

/** The stake must not already be fully spent: some of the 0.60 SOL must remain uninvested. */
function addStakeRemains(p: Params, h: OpenPosition): boolean {
  return h.invested < p.stakeSol - p.minBuySol;
}

/** The price must have stepped 5% above the last buy's decision price. */
function addPriceStepReached(p: Params, h: OpenPosition, price: number): boolean {
  return price >= h.lastAddPrice * (1 + p.addStep);
}

/** Net SOL over the entry window must still be flowing in. */
function addFlowStillStrong(p: Params, t: CoinTape, now: number): boolean {
  return recentFlow(t, now, p.window) >= p.addNetSol;
}

/** The curve must still be fresh enough to buy: real SOL within the entry cap. */
function addReservesStillFresh(p: Params, rqSol: number): boolean {
  return rqSol <= p.maxRqSol;
}

/**
 * Whether the one add-on buy may go out. The add rides confirmation, never
 * a dip: the price must have stepped 5% above the last buy's decision
 * price, net SOL over the entry window must still be at least 0.05 SOL,
 * the position must be filled and not exiting, and the stake must not
 * already be fully spent.
 */
function addAllowed(
  p: Params,
  h: OpenPosition,
  t: CoinTape,
  now: number,
  price: number,
  rqSol: number,
): boolean {
  if (!addPositionIsLive(h)) return false;
  if (!addStakeRemains(p, h)) return false;
  if (!addPriceStepReached(p, h, price)) return false;
  if (!addFlowStillStrong(p, t, now)) return false;
  if (!addReservesStillFresh(p, rqSol)) return false;
  return true;
}

/**
 * Size a buy in SOL: the harness cap, the wanted amount, and the remaining
 * book exposure, then what free cash is left after one tx fee. Returns 0
 * when the sized amount is below the smallest buy worth sending.
 */
function sizeOrder(
  p: Params,
  maxBuyLamports: bigint,
  wantSol: number,
  exposureLeftSol: number,
  freeSol: number,
  txFeeSol: number,
): number {
  const capSol = Math.floor(Number(maxBuyLamports)) / LAMPORTS;
  let amount = Math.min(capSol, wantSol, exposureLeftSol);
  if (amount > freeSol - txFeeSol) amount = freeSol - txFeeSol;
  if (amount < p.minBuySol) return 0;
  return amount;
}

// ---------------------------------------------------------------------------
// Bookkeeping helpers used by the order builders below.
// ---------------------------------------------------------------------------

/**
 * The reserves a position is priced on: the batch mark when the harness
 * printed one for this mint, else the curve's own stored reserves.
 */
function reservesFor(
  mk: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint } | undefined,
  curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint },
): { vq: number; vt: number } {
  const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
  const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
  return { vq, vt };
}

/**
 * What one held position is costing the book right now: the larger of
 * what the bot sent in buys and what the chain says the position cost.
 * The exposure cap reads this number, so a position is never counted
 * cheaper than it really is.
 */
function positionCostSol(
  state: BotState,
  mint: Pubkey,
  h: OpenPosition,
): number {
  const onChain = Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS;
  return Math.max(h.invested, onChain);
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, CoinTape>();
  const held = new Map<Pubkey, OpenPosition>();
  const keep = Math.max(p.window, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): CoinTape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created: null,
        creator: null,
        vq0: 0,
        vt0: 1,
        devBuy: 0,
        buyers: new Set<string>(),
        bought: 0,
        soldByOthers: 0,
        trades: [],
        entries: 0,
        lastExit: -1e12,
        lastTradeSlot: -1e12,
        devSold: false,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  /**
   * Fold one batch's events into the tapes and return the mints that traded.
   * A CreateEvent opens a tape with the create-time reserves (the run-up is
   * measured against them). A TradeEvent appends to the tape, notes the
   * creator's own trades separately — a creator sell flags the coin, a
   * creator buy in the create slot counts toward the dev-buy filter — and
   * tracks every non-creator wallet's lifetime buys and sells.
   */
  const recordBatchEvents = (batch: Batch): Set<Pubkey> => {
    const traded = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = tapeOf(e.mint);
        t.created = e.slot;
        t.creator = e.creator;
        t.vq0 = Number(e.virtual_quote_reserves);
        t.vt0 = Number(e.virtual_token_reserves);
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
        t.lastTradeSlot = e.slot;
        const isDev = t.creator !== null && e.user === t.creator;
        if (!e.is_buy && isDev) t.devSold = true;
        if (e.is_buy) {
          if (isDev && e.slot === t.created) t.devBuy += sol;
          else if (!isDev) {
            t.buyers.add(e.user);
            t.bought += sol;
          }
        } else if (!isDev) {
          t.soldByOthers += sol;
        }
      }
    }
    return traded;
  };

  /**
   * Drop trades older than the longest window the strategy reads, plus a
   * few slots of slack, from every tape that traded this batch. Old trades
   * can never affect a later decision — every window the bot reads is
   * shorter than `keep` — so pruning only bounds memory, never changes a
   * signal.
   */
  const pruneOldTrades = (now: number, traded: Set<Pubkey>): void => {
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }
  };

  /**
   * How many pending orders each mint already has. A mint with a pending
   * order is left alone: the bot never stacks a second order onto one still
   * waiting to fill.
   */
  const countPendingByMint = (state: BotState): Map<Pubkey, number> => {
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }
    return pendingByMint;
  };

  /**
   * Walk the held positions and emit a sell for every one whose exit rule
   * fired. Positions are re-priced on the latest marks every batch, so an
   * exit fires in the first batch where its condition is true. A position
   * with no on-chain position left and nothing pending is forgotten (and
   * its tape notes the exit slot for the cooldown); a position whose curve
   * completed is left to the replay to close.
   */
  const buildExitOrders = (
    state: BotState,
    batch: Batch,
    now: number,
    orders: OrderInput[],
    pendingByMint: Map<Pubkey, number>,
    txFeeSol: number,
  ): void => {
    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const cap = state.hello.caps.max_orders_per_batch;
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExit = now;
          else t.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      // Price the position on the latest mark, net of curve fee and tx fee.
      const { vq, vt } = reservesFor(marks.get(mint), curve);
      const value = closeValueAfterFees(pos.token_amount, vq, vt, txFeeSol);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;
      const reason = pickExit(p, h, tapeOf(mint), now, value, cost);
      if (reason === null) continue;
      h.exiting = true;
      // A sell already in flight: wait for it instead of double-selling.
      if (pendingByMint.has(mint) && sellPending(state, mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }
  };

  /**
   * Walk the mints that traded this batch and emit buys: a first buy for a
   * mint with no position when the entry signal fires and the book has room,
   * or the single add-on buy for a held mint whose pump confirmed. Sizing
   * respects the harness cap, the wanted amount, the remaining book
   * exposure, and free cash; anything below the minimum buy is skipped.
   * Small first buys are the Sharpe play: the book fills with many small,
   * independent bets instead of a few large ones.
   */
  const buildEntryOrders = (
    state: BotState,
    now: number,
    traded: Set<Pubkey>,
    orders: OrderInput[],
    pendingByMint: Map<Pubkey, number>,
    txFeeSol: number,
  ): void => {
    const cap = state.hello.caps.max_orders_per_batch;
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mainLeft = p.maxMain - held.size;
    let exposure = 0;
    for (const [mint, h] of held) {
      exposure += positionCostSol(state, mint, h);
    }
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = held.get(mint);
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      let want: number;
      if (h === undefined) {
        // First buy: the book must have room, the curve must not have used
        // up its entries or still be in cooldown, and the opening tape
        // must read clean.
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        if (!entryOK(p, t, now, rqSol)) continue;
        want = Math.min(p.firstSol, p.stakeSol);
      } else {
        // Add once, into a confirmed breakout: the price stepped up from
        // the last buy and net SOL still flows in.
        if (!addAllowed(p, h, t, now, price, rqSol)) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        want = Math.min(p.addSol, p.stakeSol - h.invested);
      }
      const amount = sizeOrder(p, state.maxBuyLamports(mint), want, p.maxExposureSol - exposure, free, txFeeSol);
      if (amount === 0) continue;
      const lamports = BigInt(Math.floor(amount * LAMPORTS));
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
      free -= amount + txFeeSol;
      exposure += amount;
      if (h === undefined) {
        held.set(mint, {
          opened: now,
          peakValue: 0,
          invested: amount,
          exiting: false,
          filled: false,
          lastValue: 0,
          lastAddPrice: price,
        });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      } else {
        h.invested += amount;
        h.lastAddPrice = price;
      }
    }
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      // Record the batch, then forget trades too old to matter.
      const traded = recordBatchEvents(batch);
      pruneOldTrades(now, traded);
      const pendingByMint = countPendingByMint(state);
      const orders: OrderInput[] = [];
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      // Exits first, so a batch never buys more of a coin it is selling.
      buildExitOrders(state, batch, now, orders, pendingByMint, tx);
      // Then entries, sized against what the exits left free.
      buildEntryOrders(state, now, traded, orders, pendingByMint, tx);
      return orders;
    },
  };
}
