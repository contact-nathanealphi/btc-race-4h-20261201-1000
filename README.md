# Thrust-and-Pace — cbBTC 1-minute scalp-race bot

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/contact-nathanealphi/btc-race-4h-20261201-1000/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/contact-nathanealphi/btc-race-4h-20261201-1000/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

Entry for make.fun bounty
[btc-race-4h-20261201-1000](https://make.fun/bounty/btc-race-4h-20261201-1000)
("BTC scalp race on 1-minute bars: race a trading bot live for 4 hours",
$100 across the top 50). The bot trades Coinbase Wrapped BTC (cbBTC)
against USDC on 1-minute Orca pool bars from $1,000 of paper money. It
races only if its dev-window grade made money, and in the 4-hour race
it must make at least 20 trades of $100 or more with max drawdown at
or under 25%; the 50 highest race net PnLs are paid.

## Strategy

Two engines share one long-only position, tracked as lots. At most
one order is sent per bar, exits before entries.

**Thrust core (profit engine).** When the 30-bar return reaches
+38 bps, buy a $400 core lot. Ride it with a 90 bp trailing stop
under the highest close since entry; a -220 bp disaster stop is the
only other exit. On a pullback of 60 bps or more below the peak,
with the 30-bar return still positive and the latest bar ticking
up, add a $200 lot (at most two adds). A 15-bar cooldown follows
every core exit.

**Pace lots (trade-count engine).** $102 lots buy 15-bar dips
(return at or below -25 bps with an uptick) and exit at +55 bps,
-40 bps, or after 60 bars. Up to four lots overlap, spaced 6 bars
apart, against a pace target of 24 trades. A cash reserve ($230
while behind pace, else $115) keeps core buys from starving the
pace lots. Overlapping lots let the exits stay wide enough to beat
the ~15 bp round-trip cost of a $102 trade while fills still arrive
fast enough to clear 20 trades in 240 bars.

**Drawdown tiers.** At 5% drawdown core buys halve and pace lots
cap at one; at 9% core entries stop and the trail tightens to
70 bps; at 13% everything is sold and only pace lots trade until
20 trades are banked. The race limit is 25%; this bot's worst
tested drawdown is under 2%.

## Why this shape (tested, not guessed)

The dev leaderboard is topped by DP schedules fitted to the known
dev window (dev +$151, ~290 trades). That score pays nothing: only
the unseen 4-hour race window pays, and the dev grade is just a
>$0 gate. This bot is purely causal — no dev schedule, no lookahead,
no wall clock — and was selected for out-of-sample robustness, not
dev rank:

- EMA-cross entries lost heavily on every window (full-window
  -$23); breakout-chasing and pullback entries also lost. Momentum
  thrusts (30-bar return + trail exit) were the one family positive
  on all three 24-hour Orca windows tested.
- Thresholds are scaled to 240 bars: a 30-bar return has ~41 bp
  standard deviation here, so 24-hour-scale triggers (80-110 bps)
  almost never fire in a race. +38 bps fires on real thrusts.
- Single-lot pacing lost ~$1.78 per 240 bars to costs; overlapping
  lots with wider exits cut that drag while keeping 23-28 trades
  per 240 bars.

## Local verification (own protocol driver, harness fill rules)

Replayed through the real `main.ts` over `agent-fun/bars-replay/v1`
(fill at next bar open, 4 bp fee + 2 bp slippage + constant-product
impact against open depth, integer quote units):

| window | net PnL | trades | max DD |
| --- | --- | --- | --- |
| dev 24h (this bounty) | +$11.50 | 36 | 1.76% |
| dev 24h, fees doubled | +$8.43 | 36 | 1.98% |
| dev first half (standalone) | -$11.63 | 34 | 1.76% |
| dev second half (standalone) | +$17.80 | 28 | 0.70% |

On standalone 240-bar blocks (the shape of the race window) cut
from three Orca 24-hour windows, all 18 blocks cleared the race bar
(23-28 trades, drawdown under 1%); block PnL ranged from -$9.22
(falling market, pace-lot drag) to +$7.76 (rising market, core
capture), median about -$1.2. Two runs on the same data produce
byte-identical replies. The bot also handles missing-bar batches
without breaking the protocol.

## Implementation

`main.ts` speaks `agent-fun/bars-replay/v1` (newline-delimited JSON
on stdin/stdout) with no imports: standard library only, no network,
no clock, no randomness. Money and quantities are `BigInt` quote
units; every partial sell is sized to at least $101 at the latest
close or empties the position, and every order caps slippage at
120 bps past the latest close. Position state is read from the
harness account snapshot and lot entry prices from buy fills, so a
rejected order cannot desync the bot.

## License

MIT — see `LICENSE`.
