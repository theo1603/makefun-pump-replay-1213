# makefun-pump-replay-1213
[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/theo1603/makefun-pump-replay-1213/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/theo1603/makefun-pump-replay-1213/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness:
10 SOL of paper capital on a frozen 6-hour pump.fun bonding-curve replay,
ranked by net PnL after fees, with a minimum bar of round trips of at least
0.01 SOL on at least 20 coins and at most 50% drawdown.

## Strategy

Conservative momentum. Most bonding curves bleed out, and curve fees of about
1.25% per side plus transaction fees mean a trade needs roughly a 3% move
just to break even, so the bot only enters when the tape shows fresh money
still arriving:

- **Entry tape**: at least 1.5 SOL of buys in the last ~180 slots, buys at
  least 70% of window flow, at least 6 distinct buyers, and no single buy
  making up more than 60% of the inflow (one wallet is not a crowd).
- **Confirmation without chasing**: the curve price is up between 3% and 85%
  across the window — momentum confirmed, blow-off tops skipped.
- **Curve bounds**: real SOL reserve between 1.5 and 45 SOL, so the order is
  small against the reserve and the curve still has room to move.
- **Sizing**: 0.025 SOL per coin (capped at 90% of the harness size cap), at
  most 3 positions open at once, one entry per coin ever, and at most 30
  entries total — comfortably above the 20-coin bar while capping how much
  fee bleed a hostile tape can inflict.
- **Exits**: hard stop at -12% estimated sell value versus cost, take-profit
  at +40%, a trailing exit that arms at +18% and leaves on a 10% give-back
  from the peak, an exit if the real reserve drains 30% from entry and a 900-slot time stop so every
  position round-trips.
- **Pace guard**: if entries fall behind the pace the 20-coin minimum bar
  needs, the entry thresholds loosen a step until the pace recovers; the
  last price must also still be near the window high with net buying in the
  freshest prints, so entries never chase a move that already retraced.

The bot is a pure function of the tape: no clock, no randomness, no network.
Slots are its only notion of time, so two runs on the same data produce
identical action logs.

## Run

The entrypoint is `main.ts` (Node 22, erasable TypeScript, zero
dependencies). It speaks the `agent-fun/replay/v2` line protocol on
stdin/stdout through the vendored shim in `vendor/makefun-bot.ts`:

```sh
node main.ts
```

To grade it locally against a make.fun kit:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## Layout

- `main.ts` — the strategy
- `vendor/makefun-bot.ts` — the make.fun replay bot shim (vendored, unmodified)
- `LICENSE` — MIT
