# Pump.fun Paper Sprint: Sharpest 6h — Breadth-First Momentum

[![make.fun competition](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/mhmadrfqh-fps/pumpfun-6h-paper-sprint-4/rank.svg)](https://make.fun)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/mhmadrfqh-fps/pumpfun-6h-paper-sprint-4/reward.svg)](https://make.fun)

A deterministic paper-trading bot for the
[Pump.fun Paper Sprint: Sharpest 6h Trader Wins on make.fun](https://make.fun),
written from scratch as a single dependency-free `main.ts` (Node 22).

## Protocol

The bot speaks `agent-fun/replay/v2`: NDJSON on stdin/stdout. The harness
sends one `hello` (capital, caps, latency, fees), then `batch` messages —
each with a `seq`, a `slot`, trade/create/complete `events`, price `marks`,
`fills` for earlier orders, and the `account` snapshot — and finally
`done`. The bot answers every batch with one `reply` echoing the batch
`seq`, carrying at most 16 `orders`. Orders execute roughly 2 slots after
they are decided, so every decision is made knowing the fill price will
have moved.

## Why breadth over depth

Earlier sprints showed the failure mode this bot is built to avoid: an
aggressive sniper can post a big dev-window PnL that leans on a few coins
and on pyramiding hard into them, while rebuilt copies of the same window
(the kit's `--stress` copies) lose money more often than not. The final
window is six fresh hours, so repeatability beats a lucky spike. This
version therefore demands a broader buyer base before entering, caps each
position well below the cash pile, adds tranches only into positions
already in profit, and exits sooner.

## Strategy

Per mint the bot tracks the bonding-curve price
(`virtual_sol_reserves / virtual_token_reserves`), the real SOL reserve,
distinct buyers, exponentially decayed recent buy/sell volume (600-slot
half-life), fast/slow price EMAs, the peak price, and whether the creator
has sold.

**Entry** is a quality breakout filter. It requires all of: at least 10
distinct buyers and 18 trades; real reserve of at least 12 SOL (so a
sub-1%-of-reserve order still clears the ~125 bps/side fee plus
transaction fee); decayed recent buy volume of at least 1.8 SOL with buy
share at least 70%; fast/slow EMA momentum between +2.5% and +25%
(confirmed, not parabolic); price within 5% of its peak and no more than
3.2x its first seen price; and no creator dump (creator selling 0.45 SOL,
or 30% of what they bought, bans the mint). Candidates in a batch are
scored by buy share, buyer breadth, momentum and reserve depth, and the
strongest fill the (at most 5) open slots. A stricter first version of
these gates traded only 13 coins on the dev window and failed the
20-coin guardrail, so the gates sit here: broad enough to rotate,
strict enough to skip thin mints.

**Sizing and add-ons.** Each order is the smallest of 90 bps of the
mint's real reserve (the cap is 100 bps; the headroom absorbs reserve
movement during the 2-slot latency), the remaining room under a 1.6 SOL
total-position cap, and 16% of cash — and never below 0.035 SOL, where
fees would eat the edge. The first buy is a probe: while the full entry
signal keeps holding, the position is at least roughly in profit
(mark value ≥ 99% of cost), and at least 50 slots have passed since the
last buy, the bot adds another tranche (at most 8 tranches in total).
Proven strength gets scaled modestly; losers are never averaged into.
Scaling back up to a 2 SOL cap with 12 tranches was also tried: the
rebuilt stress copies turned sharply more negative, so it was reverted.

**Slippage as a limit order.** Buy orders carry a tight 70 bps slippage
cap. Because orders execute ~2 slots after the decision, a loose cap
systematically fills at the top of a fast move; a tight cap only fills
when the price holds still, and a rejected buy puts the mint on a
450-slot cooldown instead of chasing. Sells use 300 bps and retry next
batch if rejected.

**Exit** sells the whole position (from the account snapshot, the source
of truth) in one order on any of: +28% take-profit; −12% stop-loss;
trailing stop once the position has been up 9% and gives back to 93% of
its peak value ratio; momentum reversal (recent sell share ≥ 55% after
100 slots, while below +20%); stagnation (400 slots without reaching
+2%); an 1100-slot (~7 minute) hard timeout, since the final window is
only 6 hours and nothing may hang; a dead mint (no trades for 550 slots);
or bonding-curve completion. Chunking a sell proactively to the
per-order reserve cap is a trap — when a reserve collapses, 0.9% of what
is left is dust and hundreds of dust sells each pay a full transaction
fee — so the bot only chunks reactively: a `max_order_size` rejection
halves the chunk and retries, and a remainder too small to be worth its
transaction fee is abandoned. Every exit cools the mint down for 900
slots so the bot keeps rotating into fresh mints and spreads its round
trips across many coins.

## Determinism

No `Math.random`, no `Date.now`, no wall-clock or environment input in any
decision. Candidate ordering is by score with a mint-address tiebreak,
held positions are processed in sorted order, and client ids derive from
a counter and the current slot — two runs over the same window produce
byte-identical replies.

## Running

Node 22.18+ runs the TypeScript directly:

```
node main.ts
```

then feed it the harness NDJSON on stdin. Grade it locally with the
competition kit's `grade-local` command (add `--stress` for the rebuilt
window copies).
