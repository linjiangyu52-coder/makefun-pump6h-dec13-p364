# Survivor Pullback Relay — pump.fun 6h paper replay bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/linjiangyu52-coder/makefun-pump6h-dec13-p364/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/linjiangyu52-coder/makefun-pump6h-dec13-p364/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`), entered in
[Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
on [make.fun](https://make.fun).

## Strategy

Buying a vertical top on a fresh bonding curve mostly pays for someone else's
exit. This bot instead waits for a *survivor pullback*:

- The curve is proven: at least 15 SOL of real reserves and at least 400 slots
  old, so bundled-launch dumps are already over.
- Price has pulled back 14–60% from its 300-slot high.
- Broad inflow is returning: net flow over the last 60 slots is non-negative,
  with at least 6 buys from at least 6 distinct buyers and no single buyer
  dominating the tape.

Entries start at 0.12 SOL and pyramid in 0.36 SOL adds only while price makes
new strength and net inflow continues, up to 3.6 SOL per position (always
within the 1%-of-real-reserve per-batch order cap), at most 4 main positions
and 8.5 SOL total exposure. Exits are mechanical: 25% stop against cost,
35% trailing stop once up 20%+, a fade exit when 60-slot net flow drops below
−0.5 SOL, a big-sell exit, and a 1500-slot time limit. Tiny guardrail probes
keep the distinct-coin count on pace for the 20-coin round-trip requirement.

The bot is deterministic (no clock, no randomness) and speaks
`agent-fun/replay/v2`: it answers each hello with its state, then returns
orders for every batch, sized in lamports per slot.

## Layout

- `main.ts` — the strategy (Node 22.18+, TypeScript run as-is).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.
- `LICENSE` — MIT.

Paper money only; no real funds are traded.
