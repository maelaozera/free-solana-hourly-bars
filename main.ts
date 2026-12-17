// Free Solana Hourly Bars Sprint — entry bot (agent-fun/bars-replay/v1).
//
// Strategy in one paragraph: a long-only, cross-sectional trend portfolio over
// the hourly Solana universe. Each asset gets a volatility-normalised momentum
// score from its 18h and 48h log returns. Portfolio weights tilt toward the
// stronger scores (softmax-style), shrink for assets trading below their 36h
// EMA, and are capped per asset. Gross exposure follows the median score of
// the universe, so the book leans in during broad uptrends and retreats to
// mostly cash during broad downtrends instead of riding buy-and-hold down.
// Rebalancing happens every 12 bars with a wide deadband, because the replay
// charges fees, slippage and pool impact on every fill; hourly trailing stops
// are the only orders allowed between rebalances.
//
// The bot is deterministic: no clock, no randomness, no environment, no
// network. It speaks newline-delimited JSON on stdin/stdout and nothing else.

import { createInterface } from "node:readline";

// ---------------------------------------------------------------------------
// Tunable constants. Chosen for robustness across regimes rather than fitted
// to the dev window: slow lookbacks, infrequent rebalancing, wide deadband.
// ---------------------------------------------------------------------------

// One slow parameter set for every window shape. When trading opens with
// no warm-up history (as the dev window does), the score simply uses
// whatever history has accumulated so far; the first portfolio still forms
// inside the first day.
let lookFast = 18; // bars for the shorter momentum leg
let lookSlow = 48; // bars for the longer momentum leg
let volWindow = 48; // bars of hourly returns behind the volatility estimate
let emaSpan = 36; // trend reference average
let rebalanceEvery = 12; // bars between scheduled rebalances
let deadband = 0.06; // ignore weight gaps smaller than 6% of equity
const MIN_TRADE_USD = 25; // never send dust orders into fee + impact
const TILT = 0.6; // how hard weights lean toward high scores
const BELOW_EMA_FACTOR = 0.4; // weight haircut under the trend average
const EXCLUDE_BELOW = -0.8; // scores under this leave the book entirely
const MAX_HOLDINGS = 6; // keep at most this many names
const GROSS_MIN = 0.1; // exposure floor in a broad downtrend
const GROSS_MAX = 0.97; // exposure ceiling in a broad uptrend
const GROSS_MID = 0.6; // exposure when the median score is zero
const GROSS_SLOPE = 0.5; // exposure swing per unit of tanh(median score)
const MEDIAN_SCALE = 0.7; // softening scale for the median score
const STOP_FLOOR = 0.03; // trailing stop never tighter than 3%
const STOP_VOL_MULT = 3.5; // trailing stop = this many hourly sigmas
const DEFENSIVE_WEIGHT = 0.06; // sleeve size when nothing qualifies
const BUY_SLIPPAGE_BPS = 250; // refuse buys that gap too far from last close
const SELL_SLIPPAGE_BPS = 1000; // exits should fill even after a gap
const MAX_IMPACT = 0.006; // scale a buy down rather than pay over 60bps impact
const LATE_BAR = 69; // stop opening new risk near the end of a 72h window
const GUARDRAIL_BAR = 54; // by here the minimum-trades guardrail must be safe
const GUARDRAIL_TRADES = 8; // minimum filled trades the scorer asks for

// ---------------------------------------------------------------------------
// Wire shapes (only the fields this bot reads).
// ---------------------------------------------------------------------------

interface HelloSymbol {
  symbol: string;
  price_scale: number;
  qty_scale: number;
}

interface Hello {
  type: "hello";
  symbols: HelloSymbol[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_orders_per_bar: number; max_weight_bps: number };
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  o: string;
  c: string;
  c_depth: string[];
}

interface Fill {
  status: string;
}

interface Position {
  symbol: string;
  qty: string;
}

interface Batch {
  type: "batch";
  seq: number;
  bars: Bar[];
  fills: Fill[];
  account: {
    cash_quote_units: string;
    positions: Position[];
    equity_quote_units: string;
  };
}

interface Order {
  side: "buy" | "sell";
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

// ---------------------------------------------------------------------------
// Per-symbol state kept across batches.
// ---------------------------------------------------------------------------

interface SymbolState {
  symbol: string;
  priceScale: number;
  closes: number[];
  ema: number;
  lastClose: number;
  lastDepth: number[]; // pool depth per hop, in quote currency units
  peakClose: number; // highest close since the position was opened
}

const symbols = new Map<string, SymbolState>();
let quoteScale = 6;
let warmupBars = 0;
let maxOrdersPerBar = 16;
let weightCap = 0.24;
let lastRebalanceSeq = -1000;
let awaitingCash = false;
let filledTrades = 0;
let orderCounter = 0;

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

// Volatility-normalised momentum: each leg is a log return divided by the
// return's own expected dispersion, so a meme coin and SOL are comparable.
function scoreSymbol(state: SymbolState): { score: number; vol: number } | null {
  const closes = state.closes;
  const n = closes.length;
  if (n < 14) return null;
  const slow = Math.min(lookSlow, n - 1);
  const fast = Math.min(lookFast, Math.max(6, Math.floor(slow / 2)));
  const volBars = Math.min(volWindow, n - 1);
  let mean = 0;
  const rets: number[] = [];
  for (let i = n - volBars; i < n; i++) {
    const r = Math.log(closes[i] / closes[i - 1]);
    rets.push(r);
    mean += r;
  }
  mean /= rets.length;
  let variance = 0;
  for (const r of rets) variance += (r - mean) * (r - mean);
  const vol = Math.max(Math.sqrt(variance / rets.length), 0.0015);
  const last = closes[n - 1];
  const fastLeg = Math.log(last / closes[n - 1 - fast]) / (vol * Math.sqrt(fast));
  const slowLeg = Math.log(last / closes[n - 1 - slow]) / (vol * Math.sqrt(slow));
  return { score: 0.5 * fastLeg + 0.5 * slowLeg, vol };
}

// Water-filling allocation: split the gross exposure by raw weight, pinning
// any name that would exceed the per-asset cap and re-splitting the rest.
function allocate(raw: Map<string, number>, gross: number): Map<string, number> {
  const targets = new Map<string, number>();
  const active = new Map(raw);
  let remaining = gross;
  while (active.size > 0 && remaining > 1e-9) {
    let total = 0;
    for (const value of active.values()) total += value;
    if (total <= 0) break;
    const capped: string[] = [];
    for (const [symbol, value] of active) {
      if ((remaining * value) / total > weightCap) capped.push(symbol);
    }
    if (capped.length === 0) {
      for (const [symbol, value] of active) {
        targets.set(symbol, (remaining * value) / total);
      }
      break;
    }
    for (const symbol of capped) {
      targets.set(symbol, weightCap);
      remaining -= weightCap;
      active.delete(symbol);
    }
  }
  return targets;
}

function nextClientId(seq: number): string {
  orderCounter += 1;
  return `o${seq}-${orderCounter}`;
}

// Estimated constant-product impact of a trade, as a fraction of notional.
function impactOf(state: SymbolState, notionalUsd: number): number {
  let impact = 0;
  for (const depth of state.lastDepth) {
    if (depth > 0) impact += notionalUsd / depth;
  }
  return impact;
}

function decide(batch: Batch): Order[] {
  const orders: Order[] = [];
  const seq = batch.seq;
  for (const fill of batch.fills) {
    if (fill.status === "filled") filledTrades += 1;
  }
  // Record the new bars first: every signal below uses closes up to now.
  for (const bar of batch.bars) {
    const state = symbols.get(bar.symbol);
    if (!state) continue;
    const close = Number(bar.c) / 10 ** state.priceScale;
    if (!(close > 0)) continue;
    state.closes.push(close);
    if (state.closes.length > 400) state.closes.shift();
    const k = 2 / (emaSpan + 1);
    state.ema = state.ema === 0 ? close : close * k + state.ema * (1 - k);
    state.lastClose = close;
    state.lastDepth = bar.c_depth.map((d) => Number(d) / 10 ** quoteScale);
  }
  if (seq < warmupBars) return orders;

  const unit = 10 ** quoteScale;
  const cashUsd = Number(batch.account.cash_quote_units) / unit;
  const equityUsd = Number(batch.account.equity_quote_units) / unit;
  if (!(equityUsd > 0)) return orders;
  const heldQty = new Map<string, bigint>();
  for (const position of batch.account.positions) {
    heldQty.set(position.symbol, BigInt(position.qty));
  }
  const currentWeight = (symbol: string): number => {
    const state = symbols.get(symbol);
    const qty = heldQty.get(symbol);
    if (!state || !qty || qty === 0n) return 0;
    const qtyScale = qtyDecimals.get(symbol) ?? 0;
    const value = (Number(qty) / 10 ** qtyScale) * state.lastClose;
    return value / equityUsd;
  };

  const signals = new Map<string, { score: number; vol: number }>();
  for (const state of symbols.values()) {
    const signal = scoreSymbol(state);
    if (signal) signals.set(state.symbol, signal);
  }

  // Hourly trailing stops: the only orders allowed between rebalances.
  const stopped = new Set<string>();
  for (const [symbol, qty] of heldQty) {
    if (qty === 0n) continue;
    const state = symbols.get(symbol);
    if (!state) continue;
    state.peakClose = Math.max(state.peakClose, state.lastClose);
    const vol = signals.get(symbol)?.vol ?? 0.01;
    const stopDistance = Math.max(STOP_FLOOR, STOP_VOL_MULT * vol);
    if (state.peakClose > 0 && state.lastClose < state.peakClose * (1 - stopDistance)) {
      orders.push({
        side: "sell",
        client_id: nextClientId(seq),
        symbol,
        qty: qty.toString(),
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      stopped.add(symbol);
      state.peakClose = state.lastClose;
    }
  }

  const tradingBar = seq - warmupBars;
  const followUp = awaitingCash && seq - lastRebalanceSeq >= 1;
  const scheduled = seq - lastRebalanceSeq >= rebalanceEvery;
  if (!scheduled && !followUp) return trimOrders(orders);
  // Do not consume the rebalance slot before any signal exists: on a cold
  // start the first portfolio should form as soon as history allows, not
  // wait for the next scheduled slot a half-day later.
  if (signals.size === 0) return trimOrders(orders);
  lastRebalanceSeq = seq;
  awaitingCash = false;

  // Gross exposure from the breadth of momentum across the universe.
  const medianScore = median([...signals.values()].map((s) => s.score));
  // Ramp exposure in while history is still short: a score built on half a
  // day of bars deserves a smaller book than one built on two days. With a
  // proper warm-up this factor is already 1 when trading opens.
  const historyBars = Math.max(
    ...[...symbols.values()].map((s) => s.closes.length),
  );
  const historyRamp = clamp((historyBars - 12) / 36, 0.3, 1);
  const gross =
    clamp(
      GROSS_MID + GROSS_SLOPE * Math.tanh(medianScore / MEDIAN_SCALE),
      GROSS_MIN,
      GROSS_MAX,
    ) * historyRamp;

  // Rank, drop deep downtrends and anything just stopped out, keep the best.
  const ranked = [...signals.entries()]
    .filter(([symbol, s]) => s.score > EXCLUDE_BELOW && !stopped.has(symbol))
    .sort((a, b) => b[1].score - a[1].score || (a[0] < b[0] ? -1 : 1))
    .slice(0, MAX_HOLDINGS);

  const targets = new Map<string, number>();
  if (ranked.length > 0) {
    const raw = new Map<string, number>();
    for (const [symbol, signal] of ranked) {
      const state = symbols.get(symbol);
      const trendFactor =
        state && state.lastClose > state.ema ? 1 : BELOW_EMA_FACTOR;
      const tilt = Math.exp(TILT * clamp(signal.score, -1.5, 1.5));
      const volFactor = 1 / Math.sqrt(signal.vol / 0.008);
      raw.set(symbol, tilt * trendFactor * volFactor);
    }
    for (const [symbol, weight] of allocate(raw, gross)) {
      targets.set(symbol, weight);
    }
  } else {
    // Nothing qualifies: keep a small sleeve in the two least-weak names so
    // the book still participates if the tape turns, at bounded cost.
    const leastWeak = [...signals.entries()]
      .filter(([symbol]) => !stopped.has(symbol))
      .sort((a, b) => b[1].score - a[1].score || (a[0] < b[0] ? -1 : 1))
      .slice(0, 2);
    for (const [symbol] of leastWeak) targets.set(symbol, DEFENSIVE_WEIGHT);
  }

  // Sells first in the reply; note their proceeds cannot fund buys in the
  // same reply, so a rotation finishes on the follow-up bar instead.
  let soldSomething = orders.some((o) => o.side === "sell");
  for (const [symbol, qty] of heldQty) {
    if (qty === 0n || stopped.has(symbol)) continue;
    const current = currentWeight(symbol);
    const target = targets.get(symbol) ?? 0;
    if (current - target <= deadband) continue;
    const fraction = Math.min(1, (current - target) / current);
    if (fraction * current * equityUsd < MIN_TRADE_USD) continue;
    const sellQty =
      fraction >= 0.999 ? qty : BigInt(Math.floor(Number(qty) * fraction));
    if (sellQty === 0n) continue;
    orders.push({
      side: "sell",
      client_id: nextClientId(seq),
      symbol,
      qty: sellQty.toString(),
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    soldSomething = true;
    if (target === 0) {
      const state = symbols.get(symbol);
      if (state) state.peakClose = state.lastClose;
    }
  }

  // Buys, largest weight gap first, limited to cash actually on hand.
  let cashLeft = cashUsd * 0.995;
  let wantedBuys = 0;
  const buyGaps = [...targets.entries()]
    .map(([symbol, target]) => ({ symbol, gap: target - currentWeight(symbol) }))
    .filter((entry) => entry.gap > deadband)
    .sort((a, b) => b.gap - a.gap || (a.symbol < b.symbol ? -1 : 1));
  if (tradingBar < LATE_BAR) {
    for (const { symbol, gap } of buyGaps) {
      const state = symbols.get(symbol);
      if (!state) continue;
      let notional = gap * equityUsd;
      wantedBuys += notional;
      const impact = impactOf(state, notional);
      if (impact > MAX_IMPACT) notional *= MAX_IMPACT / impact;
      notional = Math.min(notional, cashLeft);
      if (notional < MIN_TRADE_USD) continue;
      cashLeft -= notional;
      orders.push({
        side: "buy",
        client_id: nextClientId(seq),
        symbol,
        notional_quote_units: String(Math.floor(notional * unit)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      if (!heldQty.get(symbol)) state.peakClose = state.lastClose;
    }
  }
  if (wantedBuys > cashUsd + MIN_TRADE_USD && soldSomething) {
    awaitingCash = true;
  }

  // Guardrail insurance: if the book somehow traded too little, rotate a
  // small slice so the minimum-trades bar is met without distorting the book.
  if (
    tradingBar >= GUARDRAIL_BAR &&
    filledTrades + orders.length < GUARDRAIL_TRADES &&
    orders.length === 0
  ) {
    const best = [...signals.entries()].sort(
      (a, b) => b[1].score - a[1].score || (a[0] < b[0] ? -1 : 1),
    )[0];
    if (best && cashUsd > 200) {
      orders.push({
        side: "buy",
        client_id: nextClientId(seq),
        symbol: best[0],
        notional_quote_units: String(Math.floor(150 * unit)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }
  }

  return trimOrders(orders);
}

function trimOrders(orders: Order[]): Order[] {
  return orders.slice(0, Math.max(1, maxOrdersPerBar));
}

const qtyDecimals = new Map<string, number>();

function onHello(hello: Hello): void {
  quoteScale = hello.capital.quote_scale;
  warmupBars = hello.warmup_bars ?? 0;
  // No parameter branch for a missing warm-up: scoreSymbol already shortens
  // its lookbacks to the history available, and locally a faster parameter
  // set only whipsawed — more trades, more fees, worse PnL in both the dev
  // window and its mirror. One slow set behaves the same in both worlds.
  maxOrdersPerBar = hello.caps.max_orders_per_bar;
  // Stay a little under the hard cap so a price move into the fill cannot
  // push a fresh position over it and get the order rejected.
  weightCap = Math.min(0.24, hello.caps.max_weight_bps / 10000 - 0.01);
  for (const entry of hello.symbols) {
    symbols.set(entry.symbol, {
      symbol: entry.symbol,
      priceScale: entry.price_scale,
      closes: [],
      ema: 0,
      lastClose: 0,
      lastDepth: [],
      peakClose: 0,
    });
    qtyDecimals.set(entry.symbol, entry.qty_scale);
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  let message: { type?: string };
  try {
    message = JSON.parse(trimmed) as { type?: string };
  } catch {
    continue;
  }
  if (message.type === "hello") {
    onHello(message as Hello);
  } else if (message.type === "batch") {
    const batch = message as Batch;
    const orders = decide(batch);
    process.stdout.write(
      JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n",
    );
  } else if (message.type === "done") {
    break;
  }
}
