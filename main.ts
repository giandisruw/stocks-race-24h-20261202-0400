// Dip-buy mean reversion + momentum ride for tokenized stocks (agent-fun/bars-replay/v1).
//
// Strategy (calibrated offline on the kit's dev window; see README.md):
//   - Three independent "legs" per symbol, each tracked from its own fill:
//       mr30  : buy when the close sits 0.40% or more below EMA(30); exit when the close
//               climbs back to EMA(30) + 0.40%, or the leg is 1.5% under cost, or 3.0% over.
//       mr120 : buy when the close sits 0.80% or more below EMA(120); exit when the close
//               climbs back to EMA(120) + 0.40%, or the same 1.5% stop / 3.0% take-profit.
//       tr    : buy when the trailing 60-bar return tops +1.5% while the close is above
//               EMA(120); exit on a 1.2% trailing stop from the leg's peak value, on the
//               60-bar return fading under -0.5%, or at +3.0% over cost.
//   - Sizing: mr30 and mr120 each buy 12.5% of equity, tr buys 25% of equity; a symbol's
//     total position never exceeds the harness's 50%-of-equity cap (checked with
//     state.weightRoom before every buy). At most two open legs of one kind per
//     symbol, so a falling market cannot be chased leg after leg. Cash is never
//     overspent inside one reply.
//   - Orders fill at the next bar's open and a full round trip costs about 42 bps, so
//     every signal demands a move well above that before it fires.
//   - Deterministic: no clock, no environment, no Math.random; every value derives from
//     the bars and fills the harness sends, in hello order, so two runs on the same data
//     produce byte-identical action logs.

import { runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// --- parameters (all in basis points unless noted) ---------------------------
const MR30_DIP_BPS = 40; // buy 0.40% below EMA(30)
const MR30_EXIT_BPS = 40; // exit 0.40% above EMA(30)
const MR120_DIP_BPS = 80; // buy 0.80% below EMA(120)
const MR120_EXIT_BPS = 40; // exit 0.40% above EMA(120)
const STOP_BPS = 150; // stop-loss: leg value 1.5% under its cost
const TAKE_BPS = 300; // take-profit: leg value 3.0% over its cost
const TREND_RETURN_BPS = 150; // 60-bar return above +1.5% to ride the trend
const TREND_FADE_BPS = -50; // 60-bar return under -0.5% to leave the trend
const TRAIL_BPS = 120; // trailing stop: 1.2% under the leg's peak value
const MR_SIZE_BPS = 1250; // 12.5% of equity per mean-reversion leg
const TREND_SIZE_BPS = 2500; // 25% of equity per trend leg
const SLIPPAGE_BPS = 300; // 3% cap from the latest close (1-minute moves are tiny)
const MIN_BARS = 120; // entries start once EMA(120) has 120 bars behind it
const STOP_COOLDOWN_BARS = 15; // no re-entry of a kind for 15 bars after its stop fires

/** Basis points per unit as a bigint (the SDK's BPS is a bigint too; keep all
 *  bps math in bigint so a number never mixes into it). */
const BPS_B = 10_000n;
const STOP_B = BigInt(STOP_BPS);
const TAKE_B = BigInt(TAKE_BPS);
const TRAIL_B = BigInt(TRAIL_BPS);

type LegKind = 'mr30' | 'mr120' | 'tr';

interface Leg {
  kind: LegKind;
  qty: bigint;
  cost: bigint; // quote units actually spent (fee included), from the buy fill
  peak: bigint; // highest value (quote units at the latest close) seen while held
}

const legs = new Map<string, Leg[]>();
const closes = new Map<string, number[]>(); // closes per symbol, by batch seq
const ema30 = new Map<string, number>();
const ema120 = new Map<string, number>();
const coolUntil = new Map<string, Map<LegKind, number>>(); // symbol -> kind -> first seq allowed
const pendingSell = new Map<string, { symbol: string; leg: Leg }>();
const pendingBuy = new Map<string, LegKind>();

function emaStep(prev: number | undefined, close: number, span: number): number {
  if (prev === undefined) return close;
  return prev + (2 / (span + 1)) * (close - prev);
}

function legList(symbol: string): Leg[] {
  let list = legs.get(symbol);
  if (list === undefined) {
    list = [];
    legs.set(symbol, list);
  }
  return list;
}

function coolMap(symbol: string): Map<LegKind, number> {
  let m = coolUntil.get(symbol);
  if (m === undefined) {
    m = new Map();
    coolUntil.set(symbol, m);
  }
  return m;
}

await runBars({
  onBatch(state: BarsState, batch) {
    // --- reconcile the fills of the orders decided on the previous batch ------
    for (const fill of batch.fills) {
      if (fill.status === 'filled') {
        if (fill.side === 'buy') {
          const kind = pendingBuy.get(fill.client_id);
          if (kind !== undefined) {
            pendingBuy.delete(fill.client_id);
            legList(fill.symbol).push({
              kind,
              qty: BigInt(fill.qty),
              cost: BigInt(fill.notional_quote_units),
              peak: 0n,
            });
          }
        } else {
          const rec = pendingSell.get(fill.client_id);
          if (rec !== undefined) {
            pendingSell.delete(fill.client_id);
            rec.leg.qty -= BigInt(fill.qty);
            if (rec.leg.qty <= 0n) {
              const list = legList(fill.symbol);
              const at = list.indexOf(rec.leg);
              if (at >= 0) list.splice(at, 1);
            }
          }
        }
      } else {
        // A rejected order frees its pending record; the leg (if any) stays held.
        pendingBuy.delete(fill.client_id);
        pendingSell.delete(fill.client_id);
      }
    }

    // --- fold this batch's bars into the indicators ---------------------------
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const c = Number(bar.c);
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(c);
      closes.set(bar.symbol, hist);
      ema30.set(bar.symbol, emaStep(ema30.get(bar.symbol), c, 30));
      ema120.set(bar.symbol, emaStep(ema120.get(bar.symbol), c, 120));
      fresh.add(bar.symbol);
    }

    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const orders: OrderInput[] = [];
    let cash = state.cash;
    const spent = new Map<string, bigint>(); // symbol -> quote units bought this reply

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const close = state.close(symbol);
      const e30 = ema30.get(symbol);
      const e120 = ema120.get(symbol);
      const hist = closes.get(symbol)!;
      if (close === null || e30 === undefined || e120 === undefined) continue;
      const c = Number(close);
      const seq = batch.seq;

      // --- exits, leg by leg --------------------------------------------------
      const list = legList(symbol);
      for (const leg of [...list]) {
        if (leg.qty <= 0n) continue;
        const value = state.value(symbol, leg.qty);
        if (value > leg.peak) leg.peak = value;
        let exit = false;
        let stopped = false;
        if (leg.kind === 'mr30' || leg.kind === 'mr120') {
          const ema = leg.kind === 'mr30' ? e30 : e120;
          const exitBps = leg.kind === 'mr30' ? MR30_EXIT_BPS : MR120_EXIT_BPS;
          if (c >= ema * (1 + exitBps / 10_000)) exit = true;
          if (value * BPS_B <= leg.cost * (BPS_B - STOP_B)) { exit = true; stopped = true; }
          if (value * BPS_B >= leg.cost * (BPS_B + TAKE_B)) exit = true;
        } else {
          const ret60 = hist.length > 60 ? c / hist[hist.length - 61] - 1 : 0;
          if (value * BPS_B <= leg.peak * (BPS_B - TRAIL_B)) exit = true;
          if (ret60 * 10_000 < TREND_FADE_BPS) exit = true;
          if (value * BPS_B >= leg.cost * (BPS_B + TAKE_B)) exit = true;
        }
        if (exit) {
          if (orders.length >= caps.max_orders_per_bar) break;
          // Drop any older pending sell for this same leg (its fill never arrived,
          // e.g. it was refused before the next batch): the new order replaces it.
          for (const [id, rec] of pendingSell) if (rec.leg === leg) pendingSell.delete(id);
          const id = state.clientId();
          orders.push({ side: 'sell', symbol, qty: leg.qty, max_slippage_bps: SLIPPAGE_BPS, client_id: id });
          pendingSell.set(id, { symbol, leg });
          if (stopped) coolMap(symbol).set(leg.kind, seq + STOP_COOLDOWN_BARS);
        }
      }

      // --- entries ------------------------------------------------------------
      if (seq < MIN_BARS) continue;
      const buy = (kind: LegKind, sizeBps: number): void => {
        if (orders.length >= caps.max_orders_per_bar) return;
        if (seq < (coolMap(symbol).get(kind) ?? -1)) return;
        // At most two open legs of one kind per symbol: stacking ever more legs
        // into a falling market is what bled the overnight session on the dev
        // window, while two legs still catch a genuine dip-and-recover.
        const openKind = legList(symbol).filter((l) => l.kind === kind).length
          + [...pendingBuy.values()].filter((k) => k === kind).length;
        if (openKind >= 2) return;
        const room = state.weightRoom(symbol) - (spent.get(symbol) ?? 0n);
        let amt = (state.equity * BigInt(sizeBps)) / BPS_B;
        if (amt > room) amt = room;
        if (amt > cash) amt = cash;
        if (amt <= 0n || amt < BigInt(fees.min_notional_quote_units)) return;
        const id = state.clientId();
        orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: SLIPPAGE_BPS, client_id: id });
        pendingBuy.set(id, kind);
        spent.set(symbol, (spent.get(symbol) ?? 0n) + amt);
        cash -= amt;
      };

      if (c <= e30 * (1 - MR30_DIP_BPS / 10_000)) buy('mr30', MR_SIZE_BPS);
      if (c <= e120 * (1 - MR120_DIP_BPS / 10_000)) buy('mr120', MR_SIZE_BPS);
      if (hist.length > 60) {
        const ret60 = c / hist[hist.length - 61] - 1;
        if (ret60 * 10_000 > TREND_RETURN_BPS && c > e120) buy('tr', TREND_SIZE_BPS);
      }
    }

    return orders;
  },
});
