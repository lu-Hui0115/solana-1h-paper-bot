// Deterministic trend-following paper-trading bot for solana-bars-1h.
// No clock, no randomness, no network: decisions depend only on bars received.
//
// Idea: hold up to 3 symbols whose short EMA is above their long EMA and whose
// 12-bar momentum is positive, ranked by momentum net of recent volatility.
// Exit on trend break, a -6% stop, or a +14% take-profit. A per-symbol
// cooldown after each exit limits churn (fees are 10 bps + slippage/impact).
// Position size is equity/4, capped by the harness weight cap, so at most
// ~75% of equity is deployed and drawdown stays contained.

import { BPS, runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST = 8;
const SLOW = 21;
const MOM_BARS = 24;
const VOL_BARS = 24;
const MAX_HOLD = 2;
const COOLDOWN = 12;
const STOP = 0.96;
const TAKE = 1.14;
const MIN_MOM = 0.01;
const MAX_SLIPPAGE_BPS = 150;

interface Series {
  closes: number[];
  emaFast: number | null;
  emaSlow: number | null;
  cooldownUntil: number;
}

const series = new Map<string, Series>();

function emaStep(prev: number | null, span: number, close: number, closes: number[]): number | null {
  if (prev !== null) return prev + (2 / (span + 1)) * (close - prev);
  if (closes.length < span) return null;
  let sum = 0;
  for (let i = closes.length - span; i < closes.length; i++) sum += closes[i];
  return sum / span;
}

function push(bar: Bar): Series {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = { closes: [], emaFast: null, emaSlow: null, cooldownUntil: -1 };
    series.set(bar.symbol, s);
  }
  const c = Number(bar.c);
  s.closes.push(c);
  if (s.closes.length > 200) s.closes.shift();
  s.emaFast = emaStep(s.emaFast, FAST, c, s.closes);
  s.emaSlow = emaStep(s.emaSlow, SLOW, c, s.closes);
  return s;
}

function momentum(s: Series, bars: number): number | null {
  const n = s.closes.length;
  if (n <= bars) return null;
  return s.closes[n - 1] / s.closes[n - 1 - bars] - 1;
}

function volatility(s: Series, bars: number): number {
  const n = s.closes.length;
  const m = Math.min(bars, n - 1);
  if (m < 2) return 0.01;
  let mean = 0;
  const rets: number[] = [];
  for (let i = n - m; i < n; i++) {
    const r = s.closes[i] / s.closes[i - 1] - 1;
    rets.push(r);
    mean += r;
  }
  mean /= m;
  let varSum = 0;
  for (const r of rets) varSum += (r - mean) * (r - mean);
  return Math.sqrt(varSum / m);
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      push(bar);
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];
    const rebalanceBar = state.seq % 4 === 0;
    const { caps, fees } = state.hello;

    // Rank candidates: uptrend + positive momentum, score = momentum / (vol + floor).
    const scored: { symbol: string; score: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      const s = series.get(symbol);
      if (s === undefined || s.emaFast === null || s.emaSlow === null) continue;
      const mom = momentum(s, MOM_BARS);
      if (mom === null) continue;
      if (s.emaFast > s.emaSlow && mom > MIN_MOM) {
        scored.push({ symbol, score: mom / (volatility(s, VOL_BARS) + 0.002) });
      }
    }
    scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    const breadth = scored.length;
    const maxHold = breadth >= 5 ? 4 : MAX_HOLD;
    const desired = new Set(scored.slice(0, maxHold).map((x) => x.symbol));

    const sells: SellInput[] = [];
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      if (held === undefined || !fresh.has(symbol)) continue;
      const s = series.get(symbol)!;
      const value = state.value(symbol, held.qty);
      const stopHit = Number(value) <= Number(held.cost) * STOP;
      const takeHit = Number(value) >= Number(held.cost) * TAKE;
      const trendBreak = s.emaFast !== null && s.emaSlow !== null && s.emaFast < s.emaSlow;
      if (stopHit || (rebalanceBar && (takeHit || trendBreak || !desired.has(symbol)))) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        s.cooldownUntil = state.seq + COOLDOWN;
      }
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const selling = new Set(sells.map((o) => o.symbol));
    let room = maxHold - (state.positions.size - selling.size);
    let cash = state.cash;
    const stake = state.equity / 4n;
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    for (const { symbol } of rebalanceBar ? scored : []) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      if (!desired.has(symbol) || state.positions.has(symbol)) continue;
      const s = series.get(symbol)!;
      if (state.seq < s.cooldownUntil) continue;
      let slice = stake < byWeight ? stake : byWeight;
      if (cash < slice) slice = cash;
      if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) break;
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= slice;
      room--;
    }
    return orders;
  },
});
