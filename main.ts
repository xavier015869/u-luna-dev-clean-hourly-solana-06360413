// Clean Hourly Solana paper bot: a defensive cross-sectional trend rotator.
//
// The final window is 72 forward hourly bars with no history handed to the bot, so the
// strategy is built around three facts: (1) buy-and-hold is fully invested from bar one,
// so sitting in cash while waiting for a signal forfeits any opening rally; (2) the
// universe is seven highly correlated Solana-ecosystem assets, so in a broad selloff
// cash is the only real hedge a long-only bot has; (3) round-trip costs (fee + modelled
// slippage, ~15 bps a side, pool impact negligible at this capital) are small next to
// hourly moves, so rotating a few times a day is affordable but churn is not free.
//
// Plan:
//   - Bar one (first tradable batch): a diversified probe, 8% of equity in every priced
//     symbol (~56% gross). This keeps pace with buy-and-hold if the window opens green
//     while leaving dry powder and limiting damage if it opens red.
//   - Every 6 bars thereafter (once 4+ closes exist): score each symbol by a
//     volatility-scaled blend of 3h/6h/12h/24h log returns and assign fixed tiers:
//     strong trend 20% of equity, clear positive trend 13%, a held name with only a
//     mildly negative score keeps its current weight (hysteresis), anything weaker
//     is exited. Entry is stricter than holding, so counter-trend bounces in a
//     falling tape are not chased. Gross exposure follows breadth on its own:
//     near-full and leader-tilted in a broad rally, mostly cash (plus a small
//     relative-strength sleeve) in a broad selloff. That asymmetry is how a
//     long-only bot beats buy-and-hold in both directions: ride the winners harder
//     than equal weight when the tape rises, and refuse to hold the losers when it
//     falls.
//   - Every bar: a trailing stop per position (exit if the close falls 5% under the
//     highest close seen while holding, or 4.5% under cost), with a 12-bar re-entry
//     cooldown so a stopped name is not bought straight back into a falling knife.
//   - Rebalances only trade deltas above 4.5% of equity; sells go first and buys
//     follow on the next batch when a rotation needs the proceeds (a sell never
//     funds a buy in the same reply). Buys are skipped if modelled pool impact
//     exceeds 40 bps.
//
// Deterministic: decisions depend only on bars and account state from the harness.
// No clock, no environment, no randomness.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const PROBE_WEIGHT = 0.08; // per symbol on the first tradable bar
const MAX_WEIGHT = 0.24; // per-symbol target cap (harness cap is 25%)
const REBALANCE_EVERY = 6; // bars between target recomputations
const MIN_HISTORY = 4; // closes needed before scoring
const TRADE_BAND = 0.045; // ignore target deltas below 4.5% of equity
const TRAIL_STOP = 0.05; // exit 5% below the holding-period peak close
const COST_STOP = 0.045; // exit 4.5% below average cost
const COOLDOWN_BARS = 12; // bars a stopped symbol stays out
const MAX_IMPACT_BPS = 40n;
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 800;
const HORIZONS: readonly (readonly [number, number])[] = [
  [3, 0.35],
  [6, 0.3],
  [12, 0.2],
  [24, 0.15],
];

/** Close history per symbol, oldest first, as plain numbers (only ratios matter). */
const closes = new Map<string, number[]>();
/** Highest close seen since the position was opened, per symbol. */
const peaks = new Map<string, number>();
/** First seq at which a stopped symbol may be bought again. */
const cooldownUntil = new Map<string, number>();
let probed = false;
let tradableBars = 0;
let ordersSent = 0;
/** True when the previous batch sold for a rotation and buys should follow now. */
let buysPending = false;

function history(symbol: string): number[] {
  let h = closes.get(symbol);
  if (h === undefined) {
    h = [];
    closes.set(symbol, h);
  }
  return h;
}

/** Volatility-scaled multi-horizon momentum score; null without enough history. */
function score(symbol: string): number | null {
  const h = history(symbol);
  if (h.length < MIN_HISTORY) return null;
  const last = h[h.length - 1]!;
  if (!(last > 0)) return null;

  // Hourly log-return volatility over the trailing day (at least the bars we have).
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - 24); i < h.length; i++) {
    if (h[i - 1]! > 0 && h[i]! > 0) rets.push(Math.log(h[i]! / h[i - 1]!));
  }
  let vol = 0.006;
  if (rets.length >= 3) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
    vol = Math.max(0.0015, Math.sqrt(variance));
  }

  let weighted = 0;
  let weightSum = 0;
  for (const [bars, weight] of HORIZONS) {
    if (h.length > bars) {
      const then = h[h.length - 1 - bars]!;
      if (then > 0) {
        // Per-root-hour return, so horizons are comparable.
        weighted += weight * (Math.log(last / then) / Math.sqrt(bars));
        weightSum += weight;
      }
    }
  }
  if (weightSum === 0) return null;
  const trend = weighted / weightSum;
  // Mild volatility penalty: a calm grinder beats a wild coin with the same drift,
  // but the square root keeps high-beta names eligible when they truly lead.
  return trend / Math.sqrt(vol / 0.006);
}

/** Target weight (fraction of equity) per symbol for this bar. */
function targetWeights(state: BarsState): Map<string, number> {
  const scored: { symbol: string; s: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    if (state.close(symbol) === null) continue;
    const s = score(symbol);
    if (s !== null) scored.push({ symbol, s });
  }
  const targets = new Map<string, number>();
  if (scored.length === 0) return targets;
  scored.sort((a, b) => b.s - a.s || (a.symbol < b.symbol ? -1 : 1));

  const positive = scored.filter((x) => x.s > 0);
  if (positive.length === 0) {
    // Nothing trends up: hold only a small relative-strength sleeve in the two
    // least-weak names (skipping any in cooldown), the rest in cash. In a falling
    // tape this still beats a fully invested equal-weight book by a wide margin,
    // and it keeps a foot in the door if the tape turns.
    const sleeve = scored.filter((x) => (cooldownUntil.get(x.symbol) ?? -1) <= state.seq).slice(0, 2);
    for (const x of sleeve) targets.set(x.symbol, 0.1);
    return targets;
  }

  // Fixed tiers instead of continuous weights: a strong trend earns a 20% slot, a
  // plain positive trend 13% (about buy-and-hold's equal slice), a held name whose
  // score is only mildly negative keeps exactly its current weight (hysteresis, so
  // borderline names are not sold and rebought on score wobble), and a clearly
  // negative name is exited. Gross exposure therefore follows breadth on its own:
  // near-full and leader-tilted in a broad rally, mostly cash in a broad selloff.
  for (const x of scored) {
    if ((cooldownUntil.get(x.symbol) ?? -1) > state.seq) continue;
    // Entry is stricter than holding: a fresh buy needs a clearly positive score,
    // so the bot does not chase every counter-trend bounce back into a falling tape.
    if (x.s > 0.003) targets.set(x.symbol, 0.2);
    else if (x.s > 0.0012) targets.set(x.symbol, 0.13);
    else if (state.positions.has(x.symbol) && x.s > -0.0012) {
      targets.set(x.symbol, currentWeight(state, x.symbol));
    }
  }
  // Never target more than 97% gross; scale down proportionally if every name is
  // strong at once (the trade band absorbs small scaling wobble).
  const total = [...targets.values()].reduce((a, b) => a + b, 0);
  if (total > 0.97) {
    for (const [symbol, w] of targets) targets.set(symbol, (w * 0.97) / total);
  }
  return targets;
}

/** Current weight (fraction of equity) of a position, 0 when not held. */
function currentWeight(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (pos === undefined || state.equity === 0n) return 0;
  return Number(state.value(symbol, pos.qty)) / Number(state.equity);
}

function sellOrder(state: BarsState, symbol: string, fraction: number): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (pos === undefined || pos.qty === 0n) return null;
  let qty = fraction >= 1 ? pos.qty : (pos.qty * BigInt(Math.floor(fraction * 1_000_000))) / 1_000_000n;
  if (qty === 0n) qty = pos.qty;
  if (qty > pos.qty) qty = pos.qty;
  return { side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS };
}

function buyOrder(state: BarsState, symbol: string, weightDelta: number, cashLeft: bigint): OrderInput | null {
  if (weightDelta <= 0 || cashLeft <= 0n) return null;
  const equity = Number(state.equity);
  let notional = BigInt(Math.floor(weightDelta * equity));
  const room = state.weightRoom(symbol);
  if (notional > room) notional = room;
  const cashCap = (cashLeft * 995n) / 1000n;
  if (notional > cashCap) notional = cashCap;
  if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  const impact = state.impactBps(symbol, notional);
  if (impact !== null && impact > MAX_IMPACT_BPS) return null;
  return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS };
}

/** Orders moving the book toward target weights; sells first, buys when cash allows. */
function rebalance(state: BarsState, buysOnly: boolean): OrderInput[] {
  const targets = targetWeights(state);
  const orders: OrderInput[] = [];
  const symbols = state.hello.symbols.map((s) => s.symbol);

  if (!buysOnly) {
    for (const symbol of symbols) {
      const held = currentWeight(state, symbol);
      const want = targets.get(symbol) ?? 0;
      if (held - want > TRADE_BAND && held > 0) {
        const order = sellOrder(state, symbol, want <= 0.005 ? 1 : (held - want) / held);
        if (order !== null) orders.push(order);
      }
    }
  }
  const soldSomething = orders.length > 0;
  if (soldSomething && state.cash < state.equity / 5n) {
    // Rotation needs the sale proceeds; buy on the next batch instead.
    buysPending = true;
    return orders;
  }
  buysPending = false;
  let cashLeft = state.cash;
  // Buy the biggest shortfalls first so the order cap never starves the leaders.
  const shortfalls = symbols
    .map((symbol) => ({ symbol, delta: (targets.get(symbol) ?? 0) - currentWeight(state, symbol) }))
    .filter((x) => x.delta > TRADE_BAND)
    .sort((a, b) => b.delta - a.delta || (a.symbol < b.symbol ? -1 : 1));
  for (const { symbol, delta } of shortfalls) {
    const order = buyOrder(state, symbol, delta, cashLeft);
    if (order !== null && order.side === 'buy') {
      orders.push(order);
      cashLeft -= BigInt(order.notional_quote_units as bigint);
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const c = Number(BigInt(bar.c));
      if (c > 0) history(bar.symbol).push(c);
    }
    if (state.warmingUp) return [];
    tradableBars++;

    // Track holding-period peaks and enforce stops before anything else.
    const stopOrders: OrderInput[] = [];
    for (const symbol of [...state.positions.keys()]) {
      const h = history(symbol);
      const last = h[h.length - 1];
      if (last === undefined) continue;
      const peak = Math.max(peaks.get(symbol) ?? last, last);
      peaks.set(symbol, peak);
      const pos = state.positions.get(symbol)!;
      const value = Number(state.value(symbol, pos.qty));
      const cost = Number(pos.cost);
      const trailedOut = last < peak * (1 - TRAIL_STOP);
      const costOut = cost > 0 && value < cost * (1 - COST_STOP);
      if (trailedOut || costOut) {
        const order = sellOrder(state, symbol, 1);
        if (order !== null) {
          stopOrders.push(order);
          cooldownUntil.set(symbol, state.seq + COOLDOWN_BARS);
          peaks.delete(symbol);
        }
      }
    }
    // Forget peaks of names no longer held (filled exits, end flattening).
    for (const symbol of [...peaks.keys()]) {
      if (!state.positions.has(symbol)) peaks.delete(symbol);
    }
    if (stopOrders.length > 0) {
      buysPending = true; // redeploy proceeds into the leaders next batch
      ordersSent += stopOrders.length;
      return stopOrders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    let orders: OrderInput[] = [];
    if (!probed) {
      probed = true;
      let cashLeft = state.cash;
      for (const { symbol } of state.hello.symbols) {
        if (state.close(symbol) === null) continue;
        const order = buyOrder(state, symbol, PROBE_WEIGHT, cashLeft);
        if (order !== null && order.side === 'buy') {
          orders.push(order);
          cashLeft -= BigInt(order.notional_quote_units as bigint);
        }
      }
    } else if (buysPending) {
      orders = rebalance(state, true);
    } else if (tradableBars % REBALANCE_EVERY === 0 && history(state.hello.symbols[0]!.symbol).length >= MIN_HISTORY) {
      orders = rebalance(state, false);
    }

    orders = orders.slice(0, state.hello.caps.max_orders_per_bar);
    ordersSent += orders.length;
    return orders;
  },
});
