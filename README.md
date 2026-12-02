# Dip-Buy Mean Reversion + Momentum Ride — Tokenized Stocks 24h Race

[![Competition](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Rank](https://make.fun/badge/stocks-race-24h-20261202-0400/giandisruw/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![Reward](https://make.fun/badge/stocks-race-24h-20261202-0400/giandisruw/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

Entry for the [stocks-race-24h-20261202-0400](https://make.fun/bounty/stocks-race-24h-20261202-0400) bounty on [make.fun](https://make.fun): a bot that trades the four tokenized stocks NVDAX, QQQX, SPYX and TSLAX against USDC, minute by minute, for 24 hours, starting from $1,000 of paper money.

## Strategy

The bot runs three independent "legs" per symbol, each tracked from its own fill, so one symbol can hold a dip-buy and a trend-ride at the same time:

- **mr30 — short dip-buy.** Buys when the close sits 0.40% or more below EMA(30). Exits when the close climbs back to EMA(30) + 0.40%, or the leg is 1.5% under its cost (stop), or 3.0% over it (take-profit). Size: 12.5% of equity.
- **mr120 — slow dip-buy.** Buys when the close sits 0.80% or more below EMA(120). Exits when the close climbs back to EMA(120) + 0.40%, or the same 1.5% stop / 3.0% take-profit. Size: 12.5% of equity.
- **tr — momentum ride.** Buys when the trailing 60-bar return tops +1.5% while the close is above EMA(120). Exits on a 1.2% trailing stop from the leg's peak value, when the 60-bar return fades under −0.5%, or at +3.0% over cost. Size: 25% of equity.

Risk controls: at most two open legs of one kind per symbol (stacking ever more legs into a falling market is what bled the overnight session on the dev window); a symbol's total position never exceeds the 50%-of-equity cap; sells never fund buys in the same reply; every order caps slippage at 3% from the latest close. A full round trip costs about 42 bps in fees, slippage and price impact, so every signal demands a move well above that before it fires.

Why this shape: on the dev window the four stocks drift only +0.15% to +1.33% over 24 hours while whipsawing minute to minute, so the kit's fast trend baselines (EMA 8/21, 24-bar momentum) all lose money to fees. Buying measured dips under a slow average and letting winners run to a fixed take-profit is what survives that regime, and the trend leg catches the occasional multi-hour run (NVDAX +1.94% in one hour on the dev window).

## Dev-window grade (local, `grade-local`)

| Metric | Value |
|---|---|
| Net PnL | **+$12.10 USDC** |
| Trades | 44 (0 rejected) |
| Max drawdown | 1.00% |
| Sharpe | 0.027 |
| Fees paid | $6.84 |
| NVDAX / TSLAX / QQQX / SPYX | +$12.11 (40 trades) / −$0.01 (4) / $0 (0) / $0 (0) |

For comparison, the kit baselines on the same window: buy-and-hold +$1.96 (4 trades), hold-cash $0, momentum −$36.40, ema-cross −$64.77, rsi-bollinger −$31.87, adx-momentum −$54.51. The 90% bootstrap interval of this entry's net PnL is −$0.02 to +$24.22 (per the grader's report); win rate 66.7%, Sortino 0.042.

Determinism: two `grade-local` runs produce byte-identical action logs (`action_log_sha256` `7fdc785c25546add81beff3fc2549658a1e9c528cb9078c6f7c4da64be633311` in both runs).

## Reproduce the local grade

From inside the unpacked kit directory (Node 22+):

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver docker
```

(On a machine without Docker, `--driver process` runs the same grading on the local Node instead.)

## Layout

- `main.ts` — the bot (Node 22, type stripping; erasable syntax only). Speaks `agent-fun/bars-replay/v1` through the SDK shim.
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit's `sdk/makefun-bars.ts`.
- `.makefun/owner.json` — claim file naming the entry wallet.
- `LICENSE` — MIT.

## Notes

- Deterministic: no clock, no environment, no randomness; every decision derives from the bars and fills the harness sends.
- The bot never trades QQQX or SPYX on the dev window: their one-minute moves are too small to clear the ~42 bps round-trip cost, so no signal fires for them there. On a livelier race window the same thresholds apply unchanged.
- Nothing in this repository is a secret or a key, and the bot makes no network calls.
