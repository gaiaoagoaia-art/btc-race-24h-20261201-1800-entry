// BTC jump mean-reversion bot for btc-race-24h-20261201-1800.
//
// The bot speaks agent-fun/bars-replay/v1: the harness sends one hello, then one
// batch per 1-minute bar of CBBTC/USDC, and this bot answers every batch with its
// orders (at most one open position, long only). An order decided on a bar fills
// at the next bar's open, paying a 4 bps fee, 2 bps slippage and its own price
// impact against the pool depth, so every trade has to earn back roughly 30 bps
// of round-trip cost before it makes money.
//
// Idea: sharp drops on this pool revert within hours; slow grinds do not. So the
// bot buys only genuine dislocations -- a close down at least 0.35% over the last
// 15 bars, a move that is also at least 1.5 standard deviations below the recent
// run of 15-bar returns -- and never buys into a waterfall (no entry while the
// 60-bar return is below -1%). It exits at +0.45% from the actual fill price,
// stops out at -2%, or gives up after 180 bars when a dislocation has not
// reverted and is a new regime instead. On the dev window the longest hold was
// 133 bars, so the 180-bar cap never binds there; it only cuts a stuck
// position an hour sooner in the live race, freeing capital for the next
// dislocation. Position size scales with realised
// 1-minute volatility (full size in calm bars, down to half size in wild ones),
// no new entries in the last 120 bars of the window, and no entries while equity
// sits more than 10% below its peak.
//
// Everything here is a pure function of the bars seen so far: no clock, no
// randomness, no network, no files. Two runs on the same bars send the same
// orders, bar for bar.

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Entry: 15-bar log return at or below -0.35%, with a z-score at or below -1.5
// against the trailing 120 fifteen-bar returns, and the 60-bar log return above
// -1% (the regime filter: stand aside in strong trends).
const DROP_LOG = -0.0035;
const Z_MAX = -1.5;
const REGIME_MIN_LOG = -0.01;
// Exit: take profit +0.45% / stop -2% off the actual fill, max hold 180 bars.
const TAKE_PROFIT = 0.0045;
const STOP_LOSS = -0.02;
const MAX_HOLD_BARS = 180;
// Sizing: full size while 60-bar realised 1-minute volatility is at or below
// 7 bps, scaled down as volatility rises, floored at half size.
const VOL_REF = 0.0007;
const SIZE_FLOOR = 0.5;
// Guardrails: no new entries in the final 120 bars of the 1440-bar window, and
// none while equity is more than 10% below its peak.
const NO_ENTRY_AFTER_SCORED = 1320;
const MAX_DD_FOR_ENTRY = 0.1;
// Orders never accept more than 150 bps of move from the latest close.
const MAX_SLIPPAGE_BPS = 150;

// How many closes of history an entry needs: 61 for the 60-bar return, 136 for
// the trailing 15-bar returns behind the z-score.
const MIN_CLOSES = 61;
const Z_HISTORY = 136;
const Z_SAMPLES = 120;

let priceScale = 5;
let quoteScale = 6;

// Closes in USDC, oldest first, one per bar seen (warm-up bars included).
const closes: number[] = [];
// The open position's actual fill: price in USDC and the batch seq it filled on.
// Both are set only when a buy fill arrives in a batch, cleared on a sell fill.
let fillPrice = 0;
let fillSeq = -1;
// Equity peak in USDC, for the drawdown guard.
let peakEquity = 1000;

function logReturn(now: number, ago: number): number {
  return Math.log(now / ago);
}

function sd(values: number[]): number {
  const n = values.length;
  if (n < 2) return 0;
  const mean = values.reduce((s, x) => s + x, 0) / n;
  return Math.sqrt(values.reduce((s, x) => s + (x - mean) * (x - mean), 0) / n);
}

// Realised 1-minute volatility over the last 60 closes, as a log-return sd.
function vol60(): number {
  const n = closes.length;
  if (n < 61) return 0;
  const rets: number[] = [];
  for (let k = n - 60; k < n; k++) rets.push(logReturn(closes[k], closes[k - 1]));
  return sd(rets);
}

// Z-score of the current 15-bar log return against the trailing 120 fifteen-bar
// returns. Returns a very negative number while history is still too short, so
// the z check passes until the sample exists.
function z15(): number {
  const n = closes.length;
  if (n < Z_HISTORY) return -99;
  const cur = logReturn(closes[n - 1], closes[n - 16]);
  const sample: number[] = [];
  for (let k = n - Z_SAMPLES; k < n - 15; k++) sample.push(logReturn(closes[k], closes[k - 15]));
  const mean = sample.reduce((s, x) => s + x, 0) / sample.length;
  const sigma = sd(sample);
  if (sigma === 0) return -99;
  return (cur - mean) / sigma;
}

await runBars({
  onHello(state) {
    const sym = state.symbols.get(SYMBOL);
    if (sym !== undefined) priceScale = sym.price_scale;
    quoteScale = state.hello.capital.quote_scale;
  },

  onBatch(state, batch) {
    // Fold this batch's bar into history, and learn the actual fill price of
    // any order that filled on it.
    for (const bar of batch.bars) {
      if (bar.symbol === SYMBOL) closes.push(Number(bar.c) / 10 ** priceScale);
    }
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        fillPrice = Number(fill.price) / 10 ** priceScale;
        fillSeq = batch.seq;
      } else {
        fillPrice = 0;
        fillSeq = -1;
      }
    }
    if (closes.length === 0) return [];

    const close = closes[closes.length - 1];
    const position = state.positions.get(SYMBOL);
    const holding = position !== undefined && BigInt(position.qty) > 0n;
    const cash = Number(state.cash) / 10 ** quoteScale;
    const equity = Number(state.equity) / 10 ** quoteScale;
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = 1 - equity / peakEquity;
    // Scored bars exclude the warm-up batches at the start of the window.
    const scoredSeq = state.seq - state.warmupBars;

    // Exit first: the position is priced off its actual fill, never off the
    // bar that signalled the entry.
    if (holding && fillPrice > 0) {
      const ret = close / fillPrice - 1;
      const held = state.seq - fillSeq;
      if (ret >= TAKE_PROFIT || ret <= STOP_LOSS || held >= MAX_HOLD_BARS) {
        return [
          {
            side: 'sell',
            symbol: SYMBOL,
            qty: position.qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          },
        ];
      }
      return [];
    }
    if (holding) return [];

    // Entry: only on a scored bar, with enough history, inside the window,
    // and while the equity drawdown guard allows it.
    if (state.warmingUp) return [];
    if (scoredSeq >= NO_ENTRY_AFTER_SCORED) return [];
    if (drawdown > MAX_DD_FOR_ENTRY) return [];
    if (closes.length <= MIN_CLOSES) return [];

    const n = closes.length;
    const r15 = logReturn(close, closes[n - 16]);
    const r60 = logReturn(close, closes[n - 61]);
    if (r15 > DROP_LOG) return [];
    if (z15() > Z_MAX) return [];
    if (r60 <= REGIME_MIN_LOG) return [];

    // Volatility-scaled sizing: full size in calm bars, down to half size as
    // 1-minute volatility rises. Cash is the binding cap (max weight is 100%).
    const vol = vol60();
    const frac = Math.max(SIZE_FLOOR, Math.min(1, VOL_REF / Math.max(vol, 1e-6)));
    const room = Number(state.weightRoom(SYMBOL)) / 10 ** quoteScale;
    const spend = Math.min(cash, room) * frac;
    const units = Math.floor(spend * 10 ** quoteScale);
    if (units < 1_000_000) return []; // below the $1 minimum notional
    return [
      {
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: units.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      },
    ];
  },
});
