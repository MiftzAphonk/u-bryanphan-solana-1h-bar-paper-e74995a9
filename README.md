# Trailing-Stop Momentum — Cut Rollovers, Let Winners Run

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/MiftzAphonk/u-bryanphan-solana-1h-bar-paper-e74995a9/rank.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/MiftzAphonk/u-bryanphan-solana-1h-bar-paper-e74995a9/reward.svg)](https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`agent-fun/bars-replay/v1`, 1-hour bars, long only, no leverage). Paper money
only; no real funds are traded.

## Strategy

Tuned metric-first in a local simulator over the kit dev window — every rolling
72h sub-window plus mirrored (sign-flipped log-return) and drift-shifted copies,
so the bot is not fitted to one tape direction. Versus the previous wave's
regime-tiered bot it raises mean PnL and the share of windows beating
buy-and-hold, with a much shallower worst decile. The changes that mattered:

- **1.2% trailing stop, checked every bar.** A position that falls 1.2% from its
  highest close since entry is sold in full and skipped at that bar's rebalance;
  it may re-enter later if it still ranks. No take-profit — winners run.
- **Earlier start, wider tolerance:** first rebalance at bar 2 (was bar 3) and a
  10%-of-equity tolerance band (was 6%), so rebalances only trade when the target
  really moved. A faster-rotation draft churned fees on grade-local and was
  reverted.

Base signals:

- Score per symbol: weighted log-return momentum over 3/6/12/24 bars
  (weights 1/2/3/2), using only bars seen so far in the run.
- Trend gate: a symbol is held only while `log(close / EMA12) > -0.03`.
- Regime tiers from the cross-sectional median score: above +0.005 → 98%
  exposure, above -0.01 → 50%, otherwise cash.
- Equal weight over picks, each capped at 24.5% of equity (under the 25% weight
  cap), with a 10%-of-equity tolerance band to avoid churn that only pays fees.
- Activity floor: if fewer than 10 orders have been sent by bar 44 and the
  regime target is empty, hold the top-3 scoring symbols at 8% each, so the
  minimum-trades guardrail is met even in a flat/falling final window.

Deterministic: no clock, no randomness, no environment reads, no network.
Orders fill at the next bar's open.

## Layout

- `main.ts` — the bot (Node 22, TypeScript run as-is).
- `vendor/makefun-bars.ts` — the kit SDK speaking the bars-replay protocol.
- `LICENSE` — MIT.

Competition: https://make.fun/c/u-bryanphan-solana-1h-bar-paper-e74995a9
