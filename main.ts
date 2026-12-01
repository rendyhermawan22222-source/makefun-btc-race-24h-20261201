// Lembah — a staged dip-buy BTC bot for make.fun `btc-race-24h-20261201-1800`.
//
// Trades Coinbase Wrapped BTC (CBBTC) against USDC on 1-minute bars, long
// only, under the agent-fun/bars-replay/v1 protocol. Node 22, erasable
// TypeScript, standard library only; the wire protocol is handled by the
// kit's TypeScript SDK shim, copied byte-for-byte into vendor/makefun-bars.ts.
//
// The idea, in one paragraph: one clean valley ride. The bot waits for BTC
// to wash out at least 1% below its 2-hour high, then buys the valley in
// two stages — a half-size probe once the fall has stopped sliding, and
// the rest once the bounce confirms (or the valley gets deeper and
// cheaper). It then rides the bounce with a +4% take-profit, a -2% hard
// stop, and a trailing stop that locks the gain once the trade is +2% up.
// After a take-profit it stops for the day; after a stop-loss it is
// allowed one more valley, and never more than two rides in total. A
// full-size round trip costs about 26 bps in fees, slippage and impact,
// so a ride has to catch a move far bigger than that — which is why the
// bot only enters a real washout and then gets out cleanly instead of
// scalping every wiggle. If the day never washes out at all, a late
// safety net buys a healthy grind-up in the final hours so the bot still
// trades; it is a net, not a second strategy.
//
// Everything is deterministic: the only state is the closes seen so far
// plus the fills the harness reports, and the bot never reads the clock,
// the environment, or any randomness.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

/** Rolling-high window for the washout, in bars (2 hours). */
const HIGH_BARS = 120;
/** How far below the 2-hour high the close must sit to call it a washout, in bps. */
const DIP_BPS = 100;
/** Stabilisation window, in bars: the fall must have stopped sliding. */
const STAB_BARS = 15;
/** The 15-bar return must be above this (bps) to enter: not still plunging. */
const STAB_MIN_BPS = -30;
/** The probe spends this share of cash, in bps. */
const PROBE_BPS = 5000;
/** Stage two fires when the close is this far (bps) above the probe fill: bounce confirmed. */
const ADD_UP_BPS = 50;
/** ...or this far (bps) below it: the valley got deeper and cheaper. */
const ADD_DOWN_BPS = 60;
/** Bars to wait after an exit before the next ride may start. */
const COOLDOWN_BARS = 60;
/** No new ride after this bar (the last two hours are for riding, not entering). */
const LAST_ENTRY_BAR = 1320;
/** A ride that has not paid off after this many bars is stale and is closed if it is flat. */
const MAX_HOLD_BARS = 720;

/** The late safety net: only when no ride has happened at all. */
const LATE_BAR = 1140;
/** ...in a healthy grind-up: close above this long average... */
const LATE_SMA_BARS = 240;
/** ...with a 60-bar return inside this band, in bps (rising, not extended). */
const LATE_MIN_BPS = 30;
const LATE_MAX_BPS = 150;

/** Slippage cap on every order, 1% past the close it was decided on. */
const MAX_SLIPPAGE_BPS = 100;

/** The exit parameters of one ride. */
interface RidePlan {
  tpBps: number;
  slBps: number;
  trailArmBps: number;
  trailGiveBps: number;
}

const MAIN_PLAN: RidePlan = { tpBps: 400, slBps: 200, trailArmBps: 200, trailGiveBps: 100 };
const LATE_PLAN: RidePlan = { tpBps: 200, slBps: 150, trailArmBps: 100, trailGiveBps: 75 };

/** The closes seen so far, oldest first (capped at LATE_SMA_BARS). */
const closes: number[] = [];

/** 0 = flat, 1 = probe in, 2 = full size in. */
let stage = 0;
/** Fill price of the probe buy, in USDC per CBBTC. */
let probeFill = 0;
/** Bar seq on which the current ride's first fill landed. */
let rideBar = -1;
/** Best return (bps vs cost) seen while holding this ride. */
let peakRetBps = 0;
/** Rides started (a probe fill counts as a ride). */
let ridesUsed = 0;
/** True once a ride has banked its take-profit: no more entries that day. */
let tookProfit = false;
/** Bar seq of the last exit fill. */
let lastExitBar = -1000000;
/** Why the sell currently in flight was sent; cleared if it is rejected. */
let pendingExit = '';
/** The exit parameters of the ride currently open. */
let plan: RidePlan = MAIN_PLAN;

/** Return of the held position vs its cost, in bps (bigint-exact). */
function retBps(state: BarsState): number {
  const pos = state.positions.get(SYMBOL);
  if (pos === undefined || pos.cost === 0n) return 0;
  const value = state.value(SYMBOL, pos.qty);
  return Number((value * 10000n) / pos.cost) - 10000;
}

/** Highest close of the last HIGH_BARS bars, or null before any bar. */
function rollingHigh(): number | null {
  if (closes.length === 0) return null;
  const from = Math.max(0, closes.length - HIGH_BARS);
  let high = closes[from];
  for (let i = from + 1; i < closes.length; i++) if (closes[i] > high) high = closes[i];
  return high;
}

/** Simple average of the last `n` closes, or null before `n` bars. */
function sma(n: number): number | null {
  if (closes.length < n) return null;
  let sum = 0;
  for (let i = closes.length - n; i < closes.length; i++) sum += closes[i];
  return sum / n;
}

/** Return over the last `n` bars, in bps, or null before `n` bars. */
function retOver(n: number): number | null {
  if (closes.length < n + 1) return null;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - n];
  return ((now - then) / then) * 10000;
}

/** Fold the fills of the batch just received into the ride tracking. */
function onFills(state: BarsState, batch: Batch): void {
  const sym = state.symbols.get(SYMBOL);
  const scale = sym === undefined ? 5 : sym.price_scale;
  for (const f of batch.fills) {
    if (f.symbol !== SYMBOL) continue;
    if (f.status === 'filled' && f.side === 'buy') {
      if (stage === 0) {
        stage = 1;
        probeFill = Number(f.price) / 10 ** scale;
        rideBar = batch.seq;
        ridesUsed++;
      } else if (stage === 1) {
        stage = 2;
      }
    } else if (f.status === 'filled' && f.side === 'sell') {
      if (pendingExit === 'tp') tookProfit = true;
      stage = 0;
      probeFill = 0;
      rideBar = -1;
      peakRetBps = 0;
      pendingExit = '';
      lastExitBar = batch.seq;
    } else if (f.status === 'rejected' && f.side === 'sell') {
      // The exit did not happen; re-decide on the next bar.
      pendingExit = '';
    }
  }
}

function onBatch(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
  if (state.warmingUp) return [];
  onFills(state, batch);

  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];
  const sym = state.symbols.get(SYMBOL);
  if (sym === undefined) return [];
  const close = Number(bar.c) / 10 ** sym.price_scale;
  closes.push(close);
  if (closes.length > LATE_SMA_BARS) closes.shift();

  const pos = state.positions.get(SYMBOL);
  const qty = pos?.qty ?? 0n;

  // --- holding: decide the exit --------------------------------------------
  if (qty > 0n && stage > 0) {
    const ret = retBps(state);
    if (ret > peakRetBps) peakRetBps = ret;
    const heldBars = batch.seq - rideBar;
    const stale = heldBars >= MAX_HOLD_BARS && ret < 100;
    const giveBack = peakRetBps >= plan.trailArmBps && ret <= peakRetBps - plan.trailGiveBps;
    let reason = '';
    if (ret >= plan.tpBps) reason = 'tp';
    else if (ret <= -plan.slBps) reason = 'sl';
    else if (giveBack) reason = 'trail';
    else if (stale) reason = 'time';
    if (reason !== '') {
      pendingExit = reason;
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    // Stage two: the bounce confirmed, or the valley got deeper and cheaper.
    // (Main rides only: the late safety net stays half-size by design.)
    if (stage === 1 && probeFill > 0 && plan === MAIN_PLAN) {
      const vsProbe = ((close - probeFill) / probeFill) * 10000;
      if (vsProbe >= ADD_UP_BPS || vsProbe <= -ADD_DOWN_BPS) {
        const room = state.weightRoom(SYMBOL);
        let notional = state.cash;
        if (notional > room) notional = room;
        if (notional > 0n) {
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
    }
    return [];
  }
  if (qty > 0n) return []; // A fill is in flight; wait for it to land.

  // --- flat: decide the entry ----------------------------------------------
  if (tookProfit || ridesUsed >= 2) return [];
  if (batch.seq - lastExitBar < COOLDOWN_BARS) return [];
  if (batch.seq > LAST_ENTRY_BAR) return [];
  if (closes.length < STAB_BARS + 1) return [];

  const high = rollingHigh();
  const stab = retOver(STAB_BARS);
  if (high === null || stab === null) return [];
  const dipBps = ((high - close) / high) * 10000;
  const prevClose = closes[closes.length - 2];
  const uptick = close >= prevClose;

  // The main idea: a washout that has stopped sliding.
  if (dipBps >= DIP_BPS && uptick && stab > STAB_MIN_BPS) {
    plan = MAIN_PLAN;
    const room = state.weightRoom(SYMBOL);
    let notional = (state.cash * BigInt(PROBE_BPS)) / 10000n;
    if (notional > room) notional = room;
    if (notional <= 0n) return [];
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }

  // The late safety net: no washout all day, but a healthy grind-up.
  if (ridesUsed === 0 && batch.seq >= LATE_BAR) {
    const avg = sma(LATE_SMA_BARS);
    const run = retOver(60);
    if (avg !== null && run !== null && close > avg && run >= LATE_MIN_BPS && run <= LATE_MAX_BPS) {
      plan = LATE_PLAN;
      const room = state.weightRoom(SYMBOL);
      let notional = (state.cash * BigInt(PROBE_BPS)) / 10000n;
      if (notional > room) notional = room;
      if (notional <= 0n) return [];
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
  }

  return [];
}

await runBars({ onBatch });
