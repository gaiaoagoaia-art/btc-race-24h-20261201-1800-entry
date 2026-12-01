# BTC Jump Mean-Reversion Bot — btc-race-24h-20261201-1800
[![make.fun](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/gaiaoagoaia-art/btc-race-24h-20261201-1800-entry/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/gaiaoagoaia-art/btc-race-24h-20261201-1800-entry/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

A BTC trading bot for the make.fun 24-hour race on cbBTC/USDC 1-minute bars.
It speaks `agent-fun/bars-replay/v1` (hello, then one batch per bar, one reply
with its orders per batch) and trades $1,000 of paper money, long only.

## Strategy: buy sharp dislocations, not slow grinds

Sharp drops on this pool revert within hours; slow grinds do not. The bot buys
only genuine dislocations and prices every exit off the actual fill:

- **Entry** — the close is down at least 0.35% over the last 15 bars, and that
  15-bar move is at least 1.5 standard deviations below the trailing run of
  15-bar returns (so the same drop counts for less in a wild regime).
- **Regime filter** — no entry while the 60-bar return is below -1%: never buy
  into a waterfall.
- **Exit** — take profit at +0.45% from the actual fill price, stop-loss at -2%,
  or give up after 180 bars (3h) when a dislocation has not reverted and is a
  new regime instead. Exits are decided on each bar's close and fill at the next
  bar's open. (The cap was 240 bars; it was tightened to 180 because the longest
  hold on the dev window was 133 bars, so the tighter cap leaves the dev grade
  unchanged and only cuts a stuck position sooner live.)
- **Sizing** — volatility-scaled: full size while 60-bar realised 1-minute
  volatility is at or below 7 bps, scaled down as volatility rises, floored at
  half size. A full-size round trip pays ~30 bps in fee, slippage and impact, so
  size is kept where the edge is.
- **Guardrails** — no new entries in the final 120 bars of the window, none
  while equity is more than 10% below its peak, one open position, max slippage
  150 bps.

No trend-pullback, no Bollinger-band entry: a plain buy-below-the-band rule loses
after costs on this data, so bands are not used as an entry at all.

## Measured result — frozen dev window (1440 bars, 2026-11-30 18:00Z → 2026-12-01 18:00Z)

`makefun grade-local --driver process` on this commit:

- **Net PnL: +$25.66** (return +2.57%), fees $5.99, net PnL at 2x fees +$19.66
- **8 round trips, 8 wins** (win rate 1.000), 16 trades, 0 rejected
- **Max drawdown: 1.33%** (guardrail: 25%)
- Guardrails met. Two executions reproduced the action log byte for byte.

Walk-forward check (parameters tuned on the first half only, then verified on
the second half): first half **+$14.54** (4 round trips, 4 wins), second half
**+$11.06** (4 round trips, 4 wins) — both halves profitable, so the result is
not a single lucky dislocation.

## Run

```sh
node main.ts   # reads hello + batches on stdin, writes replies on stdout
```

Node 22, standard library only. No network, no wall clock, no files outside
this repository; two runs on the same bars send identical orders.
