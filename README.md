# Free Solana Hourly Bars — Trend-Tilt Portfolio Bot

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/maelaozera/free-solana-hourly-bars/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/maelaozera/free-solana-hourly-bars/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

A single-file TypeScript bot (`main.ts`, Node 22 standard library only) for
make.fun's hourly Solana bars replay. It is long-only and trades the whole
universe as one portfolio instead of betting on a single coin.

## How it decides

- **Score.** Every asset gets a volatility-normalised momentum score: its 18h
  and 48h log returns, each divided by the dispersion expected from its own
  hourly volatility. A quiet large-cap and a jumpy meme coin end up on the
  same scale.
- **Weights.** Target weights tilt toward the stronger scores
  (softmax-style), take a haircut for assets trading below their 36h EMA,
  drop anything in a deep downtrend, and respect a per-asset cap a little
  under the harness limit.
- **Exposure.** Gross exposure follows the median score of the universe:
  near fully invested in a broad uptrend, mostly cash in a broad downtrend.
  That regime switch is the main defence against buy-and-hold in a falling
  tape, and the tilt is what tries to beat it in a rising one.
- **Costs.** The replay charges fees, slippage and constant-product pool
  impact on every fill, so the bot rebalances only every 12 bars, ignores
  weight gaps under 6% of equity, refuses dust orders, and scales buys down
  rather than pay excessive impact. A rotation whose sells must settle before
  its buys can be funded completes on the next bar.
- **Risk.** Hourly trailing stops (the wider of 3% or 3.5 hourly sigmas from
  the peak close since entry) are the only orders allowed between
  rebalances. New risk stops opening near the end of the 72-hour window, and
  a small defensive sleeve plus a guardrail check keep the trade count above
  the scorer's minimum even if nothing qualifies.

The bot is deterministic — no clock, randomness, environment or network —
and speaks only the bars-replay line protocol on stdin/stdout.

Exposure also ramps in while history is short, so a cold start with no
warm-up bars forms a small first portfolio inside the first day and grows
it as the scores earn more history, instead of betting the book on half a
day of bars.

## Local check

Graded with the kit's own `grade-local` on the dev window, the bot lost
$66.33 on $10,000 while the house buy-and-hold baseline lost $869.34, with
14 trades, 1.17% maximum drawdown, no rejected orders, and the guardrails
(minimum trades, maximum drawdown) met. The dev window is one falling-tape
stretch, so that margin says more about the exposure switch than about the
final 72 hours, where a rising tape would test the tilt instead.
