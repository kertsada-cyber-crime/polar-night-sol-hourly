# Polar Night SOL Hourly Sprint

[![make.fun](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/kertsada-cyber-crime/polar-night-sol-hourly/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/kertsada-cyber-crime/polar-night-sol-hourly/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242)

RSI dip-buying trading bot for the [Polar Night SOL Hourly Sprint](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242) on make.fun — harness `bars-replay/v1`, hourly bars, long-only, 10,000 USDC paper capital.

## Strategy

Mean reversion on a falling market: in the dev window every symbol trends
down, so trend-following loses and the edge is buying deeply oversold dips
and exiting fast.

- **Entry:** Wilder RSI(14) < 22, lowest RSI first, max 6 positions at 10% of
  equity each.
- **Exit (first trigger wins):** +6.0% take-profit, −1.5% stop-loss,
  RSI(14) ≥ 55, or 10 bars held.
- **Costs respected:** fee 10 bps + slippage 5 bps + constant-product price
  impact; max slippage 200 bps per order; 25% per-symbol weight cap.

## Implementation

`main.ts` is a single self-contained Node 22 entrypoint (no dependencies).
It speaks the `agent-fun/bars-replay/v1` line protocol directly over
stdin/stdout — its own wire loop, one reply per batch echoing the batch seq —
with integer (bigint) math for money and float RSI over scaled closes.
Fully deterministic: no clock, no randomness, fixed universe order, fixed
client-id counter, so two runs produce identical action logs.

## Grade locally

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## License

MIT — see [LICENSE](LICENSE).
