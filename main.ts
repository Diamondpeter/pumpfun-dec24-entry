// Inflow-confirmed young-curve rider, Dec 24.
// Idea: most new pump.fun curves die; the ones worth a paper ticket show many
// distinct buyers pushing net SOL in during their first minutes, with price
// already confirming but not yet vertical. We buy that confirmation small,
// then leave mechanically: take-profit, stop, trailing give-back, time stop,
// or flow reversal. One round trip per mint, so the 20-coin guardrail is
// met by breadth, not by re-trading the same coin. Deterministic: no clock,
// no randomness; everything derives from batch slots and events.
import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const STAKE = 60_000_000n; // 0.06 SOL target ticket
const MIN_TICKET = 30_000_000n; // 0.03 SOL, safely above the 0.01 round-trip bar
const QUOTA_TICKET = 25_000_000n;

interface Coin {
  created: number;
  trades: number;
  buys: number;
  sells: number;
  buySol: number;
  sellSol: number;
  flow: number; // decayed signed SOL flow
  flowSlot: number;
  buyers: Set<string>;
  firstPrice: number;
  lastPrice: number;
  peakPrice: number;
  lastTradeSlot: number;
  traded: boolean;
  entrySlot: number;
  entryValue: number; // cost in SOL when filled (approx from position cost)
  peakRatio: number;
  selling: boolean;
}

const coins = new Map<string, Coin>();
let firstSlot = -1;
let roundTrips = 0;
const counted = new Set<string>();

function price(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const elapsed = batch.slot - firstSlot;

    // Fold this batch's events into per-coin flow stats.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          const p = price(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
          coins.set(e.mint, {
            created: e.slot, trades: 0, buys: 0, sells: 0, buySol: 0, sellSol: 0,
            flow: 0, flowSlot: e.slot, buyers: new Set(), firstPrice: p, lastPrice: p,
            peakPrice: p, lastTradeSlot: e.slot, traded: false, entrySlot: -1,
            entryValue: 0, peakRatio: 1, selling: false,
          });
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let c = coins.get(e.mint);
      if (!c) {
        const p = price(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        c = {
          created: e.slot, trades: 0, buys: 0, sells: 0, buySol: 0, sellSol: 0,
          flow: 0, flowSlot: e.slot, buyers: new Set(), firstPrice: p, lastPrice: p,
          peakPrice: p, lastTradeSlot: e.slot, traded: false, entrySlot: -1,
          entryValue: 0, peakRatio: 1, selling: false,
        };
        coins.set(e.mint, c);
      }
      const sol = Number(BigInt(e.quote_amount)) / SOL;
      const dt = Math.max(0, e.slot - c.flowSlot);
      c.flow *= Math.exp(-dt / 250);
      c.flowSlot = e.slot;
      c.trades += 1;
      c.lastTradeSlot = e.slot;
      if (e.is_buy) {
        c.buys += 1; c.buySol += sol; c.flow += sol;
        if (c.buyers.size < 200) c.buyers.add(e.user);
      } else {
        c.sells += 1; c.sellSol += sol; c.flow -= sol;
      }
      const p = price(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (p > 0) {
        if (c.firstPrice === 0) c.firstPrice = p;
        c.lastPrice = p;
        if (p > c.peakPrice) c.peakPrice = p;
      }
    }

    // Count completed round trips from fills (our sells that filled).
    for (const f of batch.fills) {
      if (f.side === 'sell' && f.status === 'filled' && !counted.has(f.mint)) {
        counted.add(f.mint);
        roundTrips += 1;
      }
      const c = coins.get(f.mint);
      if (c && f.side === 'sell') c.selling = false;
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // --- Exits first: mechanical, no hope. ---
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!c || !curve || curve.complete || c.selling) continue;
      if (c.entrySlot < 0) { c.entrySlot = batch.slot; c.entryValue = Number(pos.cost_lamports) / SOL; }
      const p = price(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (p <= 0 || c.entryValue <= 0) continue;
      const value = (Number(pos.token_amount) * p) / SOL;
      const ratio = value / c.entryValue;
      if (ratio > c.peakRatio) c.peakRatio = ratio;
      const held = batch.slot - c.entrySlot;
      const stale = batch.slot - c.lastTradeSlot > 900;
      const exit =
        ratio >= 4.0 ||                                   // take profit
        ratio <= 0.72 ||                                   // stop loss
        (c.peakRatio >= 1.45 && ratio <= c.peakRatio * 0.78) || // trailing give-back
        held > 9000 ||                                     // time stop (~17 min)
        stale ||                                           // dead curve, free the slot
        (c.flow < -0.6 && ratio > 1.03);                   // flow flipped while green
      if (exit) {
        c.selling = true;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 1500 });
      }
    }

    // --- Entries: rank this batch's qualifying young coins by flow quality. ---
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Orders we just sent to sell do not free a position slot until they fill.
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    // Quota guard: late in the window with few round trips, relax the gates
    // and shrink tickets so the 20-coin minimum is still reachable.
    const quotaMode = elapsed > 26000 && roundTrips + state.positions.size < 24;

    const touched = new Set<string>();
    for (const e of batch.events) if (e.event === 'TradeEvent') touched.add(e.mint);

    interface Cand { mint: string; score: number; amount: bigint }
    const cands: Cand[] = [];
    for (const mint of touched) {
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!c || !curve || curve.complete || c.traded) continue;
      if (state.positions.has(mint)) continue;
      const age = batch.slot - c.created;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const net = c.buySol - c.sellSol;
      const buyShare = c.buySol / Math.max(0.0001, c.buySol + c.sellSol);
      const runup = c.firstPrice > 0 ? c.lastPrice / c.firstPrice : 0;
      const offPeak = c.peakPrice > 0 ? c.lastPrice / c.peakPrice : 0;
      const cap = state.maxBuyLamports(mint);

      const gates = quotaMode
        ? age >= 10 && age <= 3000 && c.trades >= 6 && c.buyers.size >= 4 &&
          net >= 0.4 && buyShare >= 0.55 && realSol >= 2 && realSol <= 120 &&
          runup >= 1.02 && runup <= 6 && offPeak >= 0.8 && c.flow > 0.15
        : age >= 25 && age <= 900 && c.trades >= 45 && c.buyers.size >= 25 &&
          c.buySol >= 8 && net >= 6 && buyShare >= 0.76 &&
          realSol >= 12 && realSol <= 70 &&
          runup >= 1.15 && runup <= 2.4 && offPeak >= 0.92 && c.flow > 1.5;
      if (!gates) continue;
      const target = quotaMode ? QUOTA_TICKET : STAKE;
      const amount = cap < target ? cap : target;
      if (amount < MIN_TICKET && !quotaMode) continue;
      if (amount < 15_000_000n) continue;
      // Score: decayed flow per buyer breadth, penalise vertical runups.
      const score = c.flow * Math.min(2, c.buyers.size / 12) / (1 + Math.max(0, runup - 2));
      cands.push({ mint, score, amount });
    }
    cands.sort((a, b) => b.score - a.score);

    for (const cand of cands) {
      if (orders.length >= maxOrders || slotsFree <= 0) break;
      if (free < cand.amount + tx) break;
      const c = coins.get(cand.mint)!;
      c.traded = true;
      orders.push({ side: 'buy', mint: cand.mint, quote_lamports: cand.amount, max_slippage_bps: 900 });
      free -= cand.amount + tx;
      slotsFree -= 1;
    }

    return orders;
  },
});
