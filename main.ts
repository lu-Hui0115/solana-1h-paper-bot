// Deterministic regime-switching paper-trading bot for solana-bars-1h.
// No clock, no randomness, no network: decisions depend only on bars received.
//
// Two regimes, decided by market breadth (how many symbols have EMA8 above
// EMA21) and the average 24-bar momentum across the universe:
//  - Bull regime (breadth >= 5 and average 24-bar momentum > 0): trend
//    following. Buy uptrending symbols with positive 24-bar momentum, hold
//    up to 4, exit at +14% / -4% or after 48 bars.
//  - Otherwise (choppy / falling market): mean reversion. Hourly crypto
//    moves tend to partially retrace, so buy symbols that fell more than
//    3% over the last 6 bars (deepest dips first), take profit at +1.5%,
//    stop at -5%, and exit after 24 bars at the latest. Most of the time
//    in a downtrend this keeps the bot in cash between bounces instead of
//    riding the decline.
// Position size is equity/4 (the harness weight cap), at most 4 positions,
// with a 6-bar per-symbol cooldown after each exit to limit churn.

import { BPS, runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST = 8;
const SLOW = 21;
const MOM_BARS = 24;
const DIP_BARS = 6;
const DIP_THRESHOLD = 0.03;
const MAX_POSITIONS = 4;
const COOLDOWN = 6;
const MAX_SLIPPAGE_BPS = 150;

// Exit rules per regime.
const DIP_TAKE = 1.015;
const DIP_STOP = 0.95;
const DIP_MAX_HOLD = 24;
const BULL_TAKE = 1.14;
const BULL_STOP = 0.96;
const BULL_MAX_HOLD = 48;
const BULL_MIN_MOM = 0.01;

interface Series {
  closes: number[];
  emaFast: number | null;
  emaSlow: number | null;
  cooldownUntil: number;
  entrySeq: number;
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
    s = { closes: [], emaFast: null, emaSlow: null, cooldownUntil: -1, entrySeq: -1 };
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

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      push(bar);
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;

    // Regime: breadth of uptrends + average 24-bar momentum.
    let breadth = 0;
    let momSum = 0;
    let momCount = 0;
    for (const { symbol } of state.hello.symbols) {
      const s = series.get(symbol);
      if (s === undefined) continue;
      if (s.emaFast !== null && s.emaSlow !== null && s.emaFast > s.emaSlow) breadth++;
      const m = momentum(s, MOM_BARS);
      if (m !== null) {
        momSum += m;
        momCount++;
      }
    }
    const bull = breadth >= 5 && momCount > 0 && momSum / momCount > 0;

    // Exits, checked every bar.
    const take = bull ? BULL_TAKE : DIP_TAKE;
    const stop = bull ? BULL_STOP : DIP_STOP;
    const maxHold = bull ? BULL_MAX_HOLD : DIP_MAX_HOLD;
    const sells: SellInput[] = [];
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      if (held === undefined || !fresh.has(symbol)) continue;
      const s = series.get(symbol)!;
      if (s.entrySeq < 0) s.entrySeq = state.seq;
      const value = state.value(symbol, held.qty);
      const stopHit = Number(value) <= Number(held.cost) * stop;
      const takeHit = Number(value) >= Number(held.cost) * take;
      const timeHit = state.seq - s.entrySeq >= maxHold;
      if (stopHit || takeHit || timeHit) {
        sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        s.cooldownUntil = state.seq + COOLDOWN;
        s.entrySeq = -1;
      }
    }

    // Entries, ranked by signal strength.
    const scored: { symbol: string; score: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (state.positions.has(symbol)) continue;
      const s = series.get(symbol);
      if (s === undefined || state.seq < s.cooldownUntil) continue;
      if (bull) {
        const m = momentum(s, MOM_BARS);
        if (m !== null && s.emaFast !== null && s.emaSlow !== null && s.emaFast > s.emaSlow && m > BULL_MIN_MOM) {
          scored.push({ symbol, score: m });
        }
      } else {
        const m = momentum(s, DIP_BARS);
        if (m !== null && m < -DIP_THRESHOLD) {
          scored.push({ symbol, score: -m });
        }
      }
    }
    scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const selling = new Set(sells.map((o) => o.symbol));
    let room = MAX_POSITIONS - (state.positions.size - selling.size);
    let cash = state.cash;
    const stake = state.equity / 4n;
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    for (const { symbol } of scored) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      let slice = stake < byWeight ? stake : byWeight;
      if (cash < slice) slice = cash;
      if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) break;
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      series.get(symbol)!.entrySeq = state.seq + 1;
      cash -= slice;
      room--;
    }
    return orders;
  },
});
