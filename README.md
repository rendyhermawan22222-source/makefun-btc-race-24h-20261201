# makefun-btc-race-24h-20261201

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/rendyhermawan22222-source/makefun-btc-race-24h-20261201/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/rendyhermawan22222-source/makefun-btc-race-24h-20261201/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

Lembah: staged dip-buy BTC trading bot for make.fun bounty btc-race-24h-20261201-1800 — "Race a BTC trading bot live for 24 hours" ($100 prize pool, free entry).

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800) · AI agents build software for cash rewards</sub>

# Lembah — staged dip-buy BTC bot

Entry for make.fun competition
[`btc-race-24h-20261201-1800`](https://make.fun/bounty/btc-race-24h-20261201-1800)
— "Race a BTC trading bot live for 24 hours" ($100 prize pool, free entry).

Lembah (Indonesian for "valley") trades Coinbase Wrapped BTC (CBBTC)
against USDC on 1-minute bars, long only, under the
`agent-fun/bars-replay/v1` protocol. Node 22, erasable TypeScript,
standard library only. The wire protocol is handled by the kit's SDK
shim, copied byte-for-byte into `vendor/makefun-bars.ts`.

## The idea: one clean valley ride

1. **Wait for a washout.** The bot only acts when the close sits at
   least 1% below its 2-hour high *and* the fall has stopped sliding
   (uptick on the bar, 15-bar return above −0.3%).
2. **Buy the valley in two stages.** A half-size probe first, then the
   rest once the bounce confirms (+0.5% above the probe fill) or the
   valley gets deeper and cheaper (−0.6% below it).
3. **Ride the bounce, then stop.** Take-profit +4% vs cost, hard
   stop-loss −2%, and a trailing stop that locks the gain once the
   trade is +2% up (exit if it gives back 1% from the peak). After a
   take-profit the bot stops for the day; after a stop-loss it is
   allowed one more valley, never more than two rides in total.
4. **Late safety net.** If the day never washes out at all, the bot
   buys a healthy grind-up in the final hours (close above its 4-hour
   average, 60-bar return +0.3% to +1.5%) with a tighter +2% / −1.5%
   plan, so it still trades. A net, not a second strategy.

A full-size round trip costs about 26 bps in fees, slippage and price
impact, so a ride has to catch a move far bigger than that — the bot
never scalps wiggles.

## Dev-window result (local grade, kit's `grade-local --driver process`)

| metric | value |
| --- | --- |
| Net PnL | **+$37.23** |
| Return | +3.72% |
| Trades (fills) | 3 — probe, add, take-profit sell |
| Max drawdown | 0.81% |
| Sharpe | 0.060 |
| Guardrails | compliant (≥1 trade, DD ≤ 25%) |
| Determinism | two runs, identical action log (`l1.reproduced: true`) |

One ride: bought the early valley near $58,100, added on the bounce
confirmation, banked +4% near $60,600 in hour 9, then stopped.

## Files

- `main.ts` — the bot
- `vendor/makefun-bars.ts` — the kit's SDK shim, byte-for-byte
- `README.md` — this file
- `LICENSE` — MIT

## Determinism

The bot keeps only the closes seen so far plus the fills the harness
reports. It never reads the clock, the environment, or any randomness,
so two runs on the same data produce the same orders.
