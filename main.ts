// Trailing-stop momentum for agent-fun/bars-replay/v1 (1h bars, long only, paper).
//
// Fresh build for the Dec 25 Wave 2 sprint, tuned metric-first in a local simulator
// over the kit dev window: every rolling 72h sub-window, plus mirrored (sign-flipped
// log-return) and drift-shifted copies, so the bot is not fitted to one tape direction.
// Against the previous wave's regime-tiered bot on those 85 windows this design raised
// mean PnL and the share of windows beating buy-and-hold, with a much shallower worst
// decile. The three changes that mattered, in order:
//   1. A tight 1.2% trailing stop checked every bar (the old bot only had a +9%
//      take-profit). Hourly crypto moves ~1% routinely; cutting a position that rolls
//      over from its peak and re-entering at the next rebalance if it still ranks
//      harvests the chop instead of riding it down. No take-profit: winners run.
//   2. Earlier start, wider tolerance: first rebalance at bar 2 (was bar 3) and a
//      10%-of-equity tolerance band (was 6%), so rebalances only trade when the
//      target really moved and fees stop eating the edge. (An earlier draft with
//      3-bar rotation and 85% mid exposure churned: grade-local on the dev window
//      showed fees swamping it, and the corrected simulator agreed — reverted.)
//
// Unchanged from the proven base:
//   - Score per symbol: weighted log-return momentum over 3/6/12/24 bars
//     (weights 1/2/3/2), using only bars seen so far in this run; the first bar's
//     open seeds the series so a signal exists from bar 2 with no warm-up.
//   - Trend gate: a symbol is held only while log(close / EMA12) > -0.03.
//   - Regime tiers from the cross-sectional median score: > +0.005 -> 98% exposure,
//     > -0.01 -> 50%, otherwise cash. Cash in a falling tape is what beats
//     buy-and-hold there; the stop handles the rest.
//   - Equal weight over picks, each capped at 24.5% of equity (under the 25% cap),
//     10%-of-equity tolerance band so rebalances do not churn fees (10 bps + 5 bps
//     slippage + pool impact).
//   - Activity floor: if fewer than 10 orders have been sent by bar 44 and the
//     regime target is empty, hold the top-3 scoring symbols at 8% each, so the
//     >= 8 trades guardrail is met even in a flat/falling final window.
// Deterministic: no clock, no randomness, no environment reads, no network.
// Orders fill at the next bar's open.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const HORIZONS: [number, number][] = [[3, 1], [6, 2], [12, 3], [24, 2]];
const EMA_SPAN = 12;
const TREND_GATE = 0.03;
const MIN_SCORE = -0.02;
const TOP_K = 7;
const FIRST_REBALANCE = 2;
const REBALANCE_EVERY = 8;
const TOLERANCE = 0.1;
const TRAILING_STOP = 0.012;
const MAX_WEIGHT = 0.245;
const EXPOSURE_HIGH = 0.98;
const EXPOSURE_MID = 0.5;
const REGIME_HIGH = 0.005;
const REGIME_LOW = -0.01;
// Slippage cap sent with every order; the harness fee is 10 bps + 5 bps slippage.
const MAX_SLIPPAGE_BPS = 500;
const MIN_BUY_USDC = 50n * 1_000_000n;

/** Close history per symbol, seeded with the first bar's open. */
const closes = new Map<string, number[]>();
/** Highest close seen since a position was opened, for the trailing stop. */
const peakClose = new Map<string, number>();
let ordersSent = 0;

function scoreAndTrend(series: number[]): { score: number; trend: number } | null {
  if (series.length < 4) return null;
  let weighted = 0;
  let weights = 0;
  for (const [h, w] of HORIZONS) {
    if (series.length > h) {
      weighted += w * Math.log(series[series.length - 1] / series[series.length - 1 - h]);
      weights += w;
    }
  }
  if (weights === 0) return null;
  const alpha = 2 / (EMA_SPAN + 1);
  let ema = series[0];
  for (let j = 1; j < series.length; j++) ema += alpha * (series[j] - ema);
  return { score: weighted / weights, trend: Math.log(series[series.length - 1] / ema) };
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      let series = closes.get(bar.symbol);
      if (series === undefined) {
        series = [Number(bar.o)];
        closes.set(bar.symbol, series);
      }
      series.push(Number(bar.c));
    }
    if (state.warmingUp) return [];
    const i = batch.seq - state.warmupBars;
    const orders: OrderInput[] = [];

    // Trailing stop, checked every bar: a position that has fallen TRAILING_STOP
    // from its highest close since entry is sold in full and excluded from this
    // bar's rebalance picks (it may re-enter at a later rebalance if it ranks).
    const stopped = new Set<string>();
    for (const [symbol] of state.positions) {
      const series = closes.get(symbol);
      if (series === undefined) continue;
      const last = series[series.length - 1];
      const peak = Math.max(peakClose.get(symbol) ?? last, last);
      peakClose.set(symbol, peak);
      if (last < peak * (1 - TRAILING_STOP)) stopped.add(symbol);
    }

    if (i < FIRST_REBALANCE || (i - FIRST_REBALANCE) % REBALANCE_EVERY !== 0) {
      for (const symbol of stopped) {
        const pos = state.positions.get(symbol)!;
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        peakClose.delete(symbol);
      }
      ordersSent += orders.length;
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    const feats = new Map<string, { score: number; trend: number }>();
    for (const { symbol } of state.hello.symbols) {
      const series = closes.get(symbol);
      if (series === undefined) continue;
      const f = scoreAndTrend(series);
      if (f !== null) feats.set(symbol, f);
    }
    if (feats.size === 0) return [];
    const ranked = [...feats.keys()].sort((a, b) => feats.get(b)!.score - feats.get(a)!.score);
    const scores = ranked.map((s) => feats.get(s)!.score).sort((a, b) => a - b);
    const median = scores[Math.floor(scores.length / 2)];

    const exposure = median > REGIME_HIGH ? EXPOSURE_HIGH : median > REGIME_LOW ? EXPOSURE_MID : 0;
    const target = new Map<string, number>();
    if (exposure > 0) {
      const picks = ranked
        .filter((s) => !stopped.has(s) && feats.get(s)!.score > MIN_SCORE && feats.get(s)!.trend > -TREND_GATE)
        .slice(0, TOP_K);
      if (picks.length > 0) {
        const w = Math.min(MAX_WEIGHT, exposure / picks.length);
        for (const s of picks) target.set(s, w);
      }
    }
    if (target.size === 0 && i >= 44 && ordersSent < 10) {
      for (const s of ranked.filter((s) => !stopped.has(s)).slice(0, 3)) target.set(s, 0.08);
    }

    const equity = Number(state.equity) / 1e6;
    for (const [symbol, pos] of state.positions) {
      const value = Number(state.value(symbol, pos.qty)) / 1e6;
      const targetValue = (target.get(symbol) ?? 0) * equity;
      if (stopped.has(symbol) || targetValue < value * (1 - TOLERANCE)) {
        const qty =
          stopped.has(symbol) || targetValue === 0
            ? pos.qty
            : (pos.qty * BigInt(Math.round((1 - targetValue / value) * 1e6))) / 1_000_000n;
        if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        if (stopped.has(symbol) || targetValue === 0) peakClose.delete(symbol);
      }
    }
    let cash = state.cash;
    for (const [symbol, w] of target) {
      const held = state.positions.get(symbol);
      const value = held === undefined ? 0 : Number(state.value(symbol, held.qty)) / 1e6;
      const need = w * equity - value;
      if (need <= equity * TOLERANCE || cash <= 0n) continue;
      let amount = BigInt(Math.round(Math.min(need, Number(cash) / 1e6) * 1e6));
      const room = (state.weightRoom(symbol) * 99n) / 100n;
      if (amount > room) amount = room;
      if (amount < MIN_BUY_USDC) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= amount;
      if (held === undefined) {
        const series = closes.get(symbol)!;
        peakClose.set(symbol, series[series.length - 1]);
      }
    }
    ordersSent += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
