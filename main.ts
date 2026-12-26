// Hourly Solana trading bot for agent-fun/bars-replay/v1.
//
// Strategy (long only, deterministic, no clock/random/network):
//   Cross-sectional dip-buying with contrarian exposure. Every 8 hours the
//   universe is ranked by a reversal score: coins that fell most over the
//   last 6/12/24h and sit below their 24h mean rank highest, with a small
//   bonus for a stabilising last 2h and a penalty for thin pool depth
//   (price impact is a real cost at this size). The top 5 are held at equal
//   target weight. Total exposure rises after market-wide dips and falls
//   into mild extensions, but a confirmed strong uptrend (median 24h
//   return clearly positive) keeps exposure high instead of fading it.
//   Positions exit whole at +2% over cost (take profit into the bounce)
//   or -8% (hard stop); otherwise they are only trimmed when far above
//   target, so turnover -- and the fee/slippage/impact it pays -- stays low.
//
//   The first decision waits for 6 bars of history (warm-up bars count),
//   so the 12/24h lookbacks have something to read; with a warm-up the
//   bot trades from the first scored bar. Orders decided on a bar fill
//   at the next bar's open; sells decided at a rebalance fund the buys
//   one bar later, never in the same reply.

import { runBars, type Bar, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// --- parameters (tuned on the dev window + its mirror image, see README) ---
const FIRST_DECISION_AFTER = 6; // bars of history before the first rebalance
const REBALANCE_EVERY = 8; // hours between rebalances
const TOP_N = 5; // symbols held
const BASE_EXPOSURE = 0.75; // target invested fraction at a flat market
const DIP_GATE = -30; // exposure change per unit of median scaled 24h return
const TREND_MEDIAN = 0.004; // median scaled 24h return = confirmed uptrend
const TREND_EXPOSURE = 0.9; // exposure floor in a confirmed uptrend
const TAKE_PROFIT = 0.02; // sell whole position at +2% over cost
const STOP_LOSS = 0.08; // sell whole position at -8% under cost
const TRIM_BAND = 0.5; // hysteresis: no sell merely for leaving the top 5 // trim only when >50% above target weight
const STABILISE_W = 0.3; // (score also reads distance below the 24h mean) // weight of the last-2h turn in the score
const LIQUIDITY_W = 0.15; // thin pools pay the most impact per dollar // weight of the pool-impact penalty in the score
const MAX_SLIPPAGE_BPS = 250; // refuse fills >2.5% from the decision close
const MIN_TRADE_USD = 80; // ignore dust rebalances below this notional

interface Series {
  opens: number[];
  closes: number[];
  lastT: number;
}

const series = new Map<string, Series>();
let pendingTarget: Map<string, number> | null = null; // symbol -> weight bps
let pendingAtSeq = -1;
let filledTrades = 0;

function pushBar(bar: Bar): void {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = { opens: [], closes: [], lastT: -1 };
    series.set(bar.symbol, s);
  }
  if (bar.t === s.lastT) return;
  s.opens.push(Number(bar.o));
  s.closes.push(Number(bar.c));
  s.lastT = bar.t;
}

/** Log return over the last h bars (open of the first to close of the last). */
function trailingReturn(s: Series, h: number): number {
  const n = s.closes.length;
  const hh = Math.min(h, n);
  return Math.log(s.closes[n - 1] / s.opens[n - hh]);
}

function median(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Reversal score: higher = deeper dip, more worth buying. */
function score(state: BarsState, symbol: string, s: Series): number {
  let sc = 0;
  for (const [h, w] of [[6, 0.2], [12, 0.35], [24, 0.45]] as const) {
    const hh = Math.min(h, s.closes.length);
    sc += w * (-trailingReturn(s, h) / Math.sqrt(hh));
  }
  const window = s.closes.slice(-24);
  const sma = window.reduce((a, b) => a + b, 0) / window.length;
  sc += 0.5 * (-Math.log(s.closes[s.closes.length - 1] / sma)) / Math.sqrt(12);
  if (s.closes.length >= 3) {
    const r2 = Math.log(s.closes[s.closes.length - 1] / s.closes[s.closes.length - 3]);
    sc += (STABILISE_W * r2) / Math.sqrt(2);
  }
  // Price impact of a ~$2,000 trade against the latest pool depth.
  const impact = state.impactBps(symbol, 2_000_000_000n);
  if (impact !== null) sc -= (LIQUIDITY_W * (Number(impact) / 10_000)) / 10;
  return sc;
}

function buyOrders(state: BarsState, target: Map<string, number>, cashBudget: bigint, useBand = true): OrderInput[] {
  const orders: OrderInput[] = [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cash = cashBudget;
  for (const symbol of [...target.keys()].sort()) {
    const weightBps = target.get(symbol)!;
    const targetValue = (state.equity * BigInt(weightBps)) / 10_000n;
    const held = state.positions.get(symbol);
    const heldValue = held === undefined ? 0n : state.value(symbol, held.qty);
    const need = targetValue - heldValue;
    const threshold = BigInt(Math.round(Math.max(MIN_TRADE_USD * 1_000_000, useBand ? Number(targetValue) * TRIM_BAND : 0)));
    if (need <= threshold) continue;
    let amount = need < cash ? need : cash;
    const room = state.weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount < minNotional || amount <= 0n) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= amount;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) pushBar(bar);
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    if (state.warmingUp) return [];

    const rel = state.seq - state.warmupBars;
    const fresh = new Set(batch.bars.map((b) => b.symbol));
    const orders: OrderInput[] = [];
    const sold = new Set<string>();

    // Hourly exits: take profit into the bounce, hard stop on a collapse.
    for (const symbol of [...state.positions.keys()].sort()) {
      if (!fresh.has(symbol)) continue;
      const held = state.positions.get(symbol)!;
      const value = state.value(symbol, held.qty);
      const tp = BigInt(Math.round((1 + TAKE_PROFIT) * 10_000));
      const sl = BigInt(Math.round((1 - STOP_LOSS) * 10_000));
      if (value * 10_000n >= held.cost * tp || value * 10_000n <= held.cost * sl) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        sold.add(symbol);
      }
    }

    // Buys deferred from the last rebalance (its sells have now filled).
    if (pendingTarget !== null && state.seq >= pendingAtSeq) {
      const target = pendingTarget;
      pendingTarget = null;
      // If exits fired this bar the target is stale: drop it and let the
      // next rebalance re-rank, rather than buying yesterday's dip list.
      if (sold.size === 0) orders.push(...buyOrders(state, target, state.cash, false));
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    const firstDecision = Math.max(0, FIRST_DECISION_AFTER - state.warmupBars);
    if (rel < firstDecision || (rel - firstDecision) % REBALANCE_EVERY !== 0) {
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // Rank the fresh symbols by reversal score; ties break by symbol name.
    const scored: { symbol: string; sc: number }[] = [];
    const marketReturns: number[] = [];
    for (const { symbol } of state.hello.symbols) {
      const s = series.get(symbol);
      if (s === undefined || !fresh.has(symbol) || s.closes.length < 4) continue;
      scored.push({ symbol, sc: score(state, symbol, s) });
      const hh = Math.min(24, s.closes.length);
      marketReturns.push(trailingReturn(s, 24) / Math.sqrt(hh));
    }
    if (scored.length === 0) return orders;
    scored.sort((a, b) => (b.sc !== a.sc ? b.sc - a.sc : a.symbol < b.symbol ? -1 : 1));

    // Contrarian exposure, with a floor under a confirmed uptrend.
    const med = median(marketReturns);
    let exposure = Math.max(0.25, Math.min(1, BASE_EXPOSURE + DIP_GATE * med));
    if (med > TREND_MEDIAN) exposure = Math.max(exposure, TREND_EXPOSURE);

    const chosen = scored.slice(0, Math.min(TOP_N, scored.length)).map((x) => x.symbol);
    const maxWeight = state.hello.caps.max_weight_bps / 10_000;
    const target = new Map<string, number>();
    for (const symbol of chosen) target.set(symbol, Math.min(maxWeight, exposure / chosen.length));
    let excess = exposure - [...target.values()].reduce((a, b) => a + b, 0);
    for (const symbol of chosen) {
      if (excess <= 0) break;
      const add = Math.min(excess, maxWeight - target.get(symbol)!);
      target.set(symbol, target.get(symbol)! + add);
      excess -= add;
    }
    const targetBps = new Map([...target].map(([s, w]) => [s, Math.round(w * 10_000)]));

    // Trim positions far above target; never sell a held name just for
    // dropping out of the top N (that churn is what the fees eat).
    let soldAtRebalance = false;
    for (const symbol of [...state.positions.keys()].sort()) {
      if (sold.has(symbol) || !fresh.has(symbol)) continue;
      const held = state.positions.get(symbol)!;
      const value = state.value(symbol, held.qty);
      const targetValue = (state.equity * BigInt(targetBps.get(symbol) ?? 0)) / 10_000n;
      const limit = BigInt(Math.round(Number(targetValue) * (1 + TRIM_BAND))) + BigInt(MIN_TRADE_USD * 1_000_000);
      if (value > limit && targetValue > 0n) {
        const sellQty = (held.qty * (value - targetValue)) / value;
        if (sellQty > 0n) {
          orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          soldAtRebalance = true;
        }
      }
    }

    if (soldAtRebalance || sold.size > 0) {
      // Let the sells fill first; buy on the next bar with the proceeds in.
      pendingTarget = targetBps;
      pendingAtSeq = state.seq + 1;
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }
    orders.push(...buyOrders(state, targetBps, state.cash));

    // Guardrail fallback: if almost nothing has filled by hour 48 (e.g.
    // repeated slippage refusals), place small buys so the minimum-trades
    // bar is met with real fills rather than missed.
    if (filledTrades < 8 && rel >= 48 && orders.length === 0) {
      for (const symbol of chosen.slice(0, 4)) {
        if (!state.positions.has(symbol)) {
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: 200_000_000n,
            max_slippage_bps: 1_000,
          });
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
