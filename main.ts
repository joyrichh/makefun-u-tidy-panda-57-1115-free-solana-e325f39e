// Core-and-rotate: an asymmetric overlay on the buy-and-hold baseline.
//
// The final window is 72 hourly bars, long-only, ranked by net PnL, and a
// paid place requires beating the house buy-and-hold (an equal slice of
// every symbol on the first tradable bar, held to the flatten). Most
// textbook bots lose that race before it starts: a 24-bar momentum or
// EMA/RSI/ADX rule spends a third of a 72-bar window seeding indicators
// (there is no guaranteed warm-up), and a cash bot forfeits every up
// window. This bot instead starts exactly where buy-and-hold starts and
// only deviates on evidence:
//
//   1. Core. On the first tradable bar, buy an equal-weight slice of every
//      priced symbol (capped by max_weight_bps), holding back a 3% cash
//      reserve. Near-full exposure from bar one: no meaningful cash drag
//      if the window rips. A core buy the market refuses (slippage cap,
//      missing bar) is retried on later bars while the symbol has not
//      broken down, so the core actually gets built. The reserve is
//      deployed into the strongest held symbol from bar 12 on if rotation
//      has not used it — which also guarantees the 8-trade minimum in a
//      flat or steadily rising window where no exit ever triggers (seven
//      core buys alone would rank below every compliant entry).
//   2. Cut breakdowns. A held symbol is sold whole when its close falls
//      2.5% below its highest close since entry while its 6-bar return is
//      negative (a trailing stop with a momentum confirm, so a one-bar
//      dip inside an uptrend does not trigger it), or when the position
//      is 6% under its cost (hard stop, no confirm needed). This is the
//      asymmetry buy-and-hold lacks: downside is truncated, upside is not.
//   3. Rotate into strength. Freed cash (sell proceeds land at the next
//      open and cannot fund buys in the same reply, so buys always wait a
//      bar) re-enters a cut symbol only on renewed strength — 6-bar return
//      above +1.5%, close above its 12-bar mean, ranked in the top four by
//      a multi-horizon momentum score — and tops up the two strongest held
//      symbols toward the 25% weight cap when their 6-bar return is above
//      +1% and they sit above their 12-bar mean. Winners get concentrated;
//      losers stay cut until they prove themselves again.
//   4. Stop paying for round trips late. No new buys in the final quarter
//      of the 72-bar window (scored bar 54 on): a fresh position there has
//      too few bars left to earn back fees, slippage and pool impact
//      before the end-of-window flatten. Trailing/hard exits still run.
//
// Cost discipline: every round trip pays 10 bps fee + 5 bps modelled
// slippage + constant-product impact on each side (~30-50 bps all-in at
// these sizes), so every signal has a dead-band — entry bars are stricter
// than exit bars, and nothing flips on noise. Orders cap slippage at
// 300 bps from the decision close: generous enough for normal hourly
// moves, tight enough to refuse a gap fill; a refused order is simply
// re-decided on the next bar while its reason still holds.
//
// Determinism: no clock, environment or randomness; indicators are
// float64 + - * / over closes only, ties break by universe order, and
// money is BigInt throughout. History is collected from every batch,
// warm-up included, and every rule degrades to the history available, so
// the bot works identically with or without a warm-up.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

/** Scored bars in the final window (3 whole UTC days of hourly bars). */
const WINDOW_BARS = 72;
/** No new buys from this scored bar on (final quarter of the window). */
const LAST_BUY_BAR = 54;
/** Trailing-stop distance below the highest close since entry. */
const TRAIL = 0.025;
/** Hard stop: sell when the position is this far under its cost. */
const HARD_STOP = 0.06;
/** Re-entry needs a 6-bar return above this, close above the 12-bar mean. */
const REENTRY_RET6 = 0.015;
/** Topping up a winner needs a 6-bar return above this, above the mean. */
const ADD_RET6 = 0.01;
/** Slippage cap per order, bps from the decision close (impact included). */
const MAX_SLIPPAGE_BPS = 300;
/** Buys smaller than this share of equity are not worth their costs. */
const MIN_TRADE_BPS = 50n;

interface Track {
  /** Every close seen, oldest first (warm-up bars included). */
  closes: number[];
  /** Highest close since the current position was decided; 0 when flat. */
  peak: number;
  /** Close on the first tradable bar, for core-retry breakdown checks. */
  coreClose: number;
  /** True once a core buy for this symbol has been decided. */
  coreTried: boolean;
}

const tracks = new Map<string, Track>();
let coreStarted = false;
/** Orders decided so far; the reserve top-up runs until this is safely
 *  past the 8-trade minimum, then leftover cash waits for rotation. */
let decidedOrders = 0;

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { closes: [], peak: 0, coreClose: 0, coreTried: false };
    tracks.set(symbol, t);
  }
  return t;
}

/** Return over the last `bars` closes, or null without that much history. */
function ret(t: Track, bars: number): number | null {
  const c = t.closes;
  if (c.length <= bars) return null;
  return c[c.length - 1]! / c[c.length - 1 - bars]! - 1;
}

/** Mean of the last up-to-`bars` closes. */
function mean(t: Track, bars: number): number {
  const c = t.closes.slice(-bars);
  let sum = 0;
  for (const x of c) sum += x;
  return sum / c.length;
}

/**
 * Multi-horizon momentum score: mostly the 6-bar return, some 12-bar
 * (falling back to the 6-bar while history is short), a little 3-bar for
 * freshness. Null until 6 bars of history exist.
 */
function score(t: Track): number | null {
  const r6 = ret(t, 6);
  if (r6 === null) return null;
  const r12 = ret(t, 12) ?? r6;
  const r3 = ret(t, 3) ?? 0;
  return 0.5 * r6 + 0.3 * r12 + 0.2 * r3;
}

/** Symbols ranked by score, best first; universe order breaks ties. */
function ranked(state: BarsState): string[] {
  const scored: { symbol: string; value: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const value = score(track(symbol));
    if (value !== null) scored.push({ symbol, value });
  }
  scored.sort((a, b) => b.value - a.value);
  return scored.map((x) => x.symbol);
}

function buy(symbol: string, notional: bigint): OrderInput {
  return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const symbol of symbols) {
      const close = state.close(symbol);
      if (close !== null) track(symbol).closes.push(Number(close));
    }
    if (state.warmingUp) return [];

    const scoredBar = batch.seq - state.warmupBars;
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const minTrade = (state.equity * MIN_TRADE_BPS) / BPS;
    const weightCap = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    const priced = symbols.filter((s) => state.close(s) !== null);

    // 1. Core: equal-weight slice of every priced symbol, first tradable
    //    bar; retry refused/missing core buys for a few bars after.
    if (!coreStarted) {
      if (priced.length === 0) return [];
      coreStarted = true;
      const even = (state.cash * 97n) / (100n * BigInt(priced.length));
      const slice = even < weightCap ? even : weightCap;
      if (slice < minNotional) return [];
      const orders: OrderInput[] = [];
      for (const symbol of priced.slice(0, caps.max_orders_per_bar)) {
        const t = track(symbol);
        t.coreTried = true;
        t.coreClose = t.closes[t.closes.length - 1]!;
        t.peak = t.coreClose;
        orders.push(buy(symbol, slice));
      }
      decidedOrders += orders.length;
      return orders;
    }

    // Keep peaks current for held positions; a flat symbol has no peak.
    // (Peak is only cleared once the position is actually gone, so a
    // refused sell re-triggers on the next bar instead of resetting.)
    for (const symbol of symbols) {
      const t = track(symbol);
      if (!state.positions.has(symbol)) {
        if (t.coreTried && scoredBar >= 6) t.peak = 0;
      } else if (t.closes.length > 0) {
        const close = t.closes[t.closes.length - 1]!;
        if (close > t.peak) t.peak = close;
      }
    }

    // 2. Exits: hard stop, or trailing stop confirmed by a negative
    //    6-bar return. Sells go alone; buys wait for the proceeds.
    const sells: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      const t = track(symbol);
      if (t.closes.length === 0) continue;
      const close = t.closes[t.closes.length - 1]!;
      const value = state.value(symbol, position.qty);
      const underCost = position.cost > 0n && Number(value) / Number(position.cost) - 1 <= -HARD_STOP;
      const r6 = ret(t, 6);
      const trailing = t.peak > 0 && close < t.peak * (1 - TRAIL) && r6 !== null && r6 < 0;
      if (underCost || trailing) {
        sells.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    if (sells.length > 0) {
      const sent = sells.slice(0, caps.max_orders_per_bar);
      decidedOrders += sent.length;
      return sent;
    }

    // 4. No new buys in the final quarter of the window.
    if (scoredBar >= LAST_BUY_BAR && scoredBar < WINDOW_BARS) return [];

    // 3. Buys with the cash on hand: core retries first, then re-entries,
    //    then topping up the strongest held symbols toward the cap.
    let cash = state.cash;
    const orders: OrderInput[] = [];
    const spend = (symbol: string, want: bigint): void => {
      const room = state.weightRoom(symbol);
      let amount = want < room ? want : room;
      if (amount > cash) amount = cash;
      if (amount < minNotional || amount < minTrade) return;
      if (orders.length >= caps.max_orders_per_bar) return;
      orders.push(buy(symbol, amount));
      cash -= amount;
      const t = track(symbol);
      if (t.closes.length > 0 && !state.positions.has(symbol)) {
        t.peak = t.closes[t.closes.length - 1]!;
      }
    };

    if (scoredBar < 6) {
      for (const symbol of priced) {
        const t = track(symbol);
        if (!t.coreTried || state.positions.has(symbol)) continue;
        const close = t.closes[t.closes.length - 1]!;
        if (t.coreClose > 0 && close < t.coreClose * (1 - TRAIL)) continue; // broken down: skip
        spend(symbol, state.equity / BigInt(symbols.length));
      }
      if (orders.length > 0) {
        decidedOrders += orders.length;
        return orders;
      }
    }

    const order = ranked(state);
    for (const symbol of order.slice(0, 4)) {
      if (state.positions.has(symbol)) continue;
      const t = track(symbol);
      const r6 = ret(t, 6);
      const close = t.closes[t.closes.length - 1]!;
      if (r6 !== null && r6 > REENTRY_RET6 && close > mean(t, 12)) {
        spend(symbol, state.equity / BigInt(symbols.length));
      }
    }
    for (const symbol of order.slice(0, 2)) {
      if (!state.positions.has(symbol)) continue;
      const t = track(symbol);
      const r6 = ret(t, 6);
      const close = t.closes[t.closes.length - 1]!;
      if (r6 !== null && r6 > ADD_RET6 && close > mean(t, 12)) {
        spend(symbol, weightCap);
      }
    }
    // Deploy the reserve into the strongest held symbol from bar 12 on,
    // until the order count is safely past the 8-trade minimum. This is
    // what keeps a flat or steadily rising window (no exits, no adds)
    // compliant, and it concentrates a little more in the leader.
    if (scoredBar >= 12 && decidedOrders + orders.length < 10 && cash >= minTrade) {
      const held = order.filter((s) => state.positions.has(s));
      const target = held[0] ?? order[0];
      if (target !== undefined && !orders.some((o) => o.symbol === target)) {
        spend(target, cash);
      }
    }
    decidedOrders += orders.length;
    return orders;
  },
});
