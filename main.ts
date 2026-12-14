// Paper-trading bot: momentum entries on established bonding curves, fast exits.
// Deterministic: decisions depend only on replayed batches.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- parameters ----
const P = {
  window: 150,           // slots for flow/price momentum
  minReserveSol: 8,      // real SOL reserve range for entries
  maxReserveSol: 55,
  maxAgeSlots: 4500,     // coin must be younger than this
  minBuys: 14,
  minBuyers: 10,
  minBuyShare: 0.68,
  minNetSol: 3.5,
  minRise: 0.06,         // price change over window
  maxRise: 0.3,
  stakeMinSol: 0.0125,
  stakeMaxSol: 0.016,
  floorSol: 0.012,
  cashShare: 0.08,
  buySlipBps: 500,
  sellSlipBps: 3000,
  takeProfit: 0.20,
  trailArm: 0.10,
  stopLoss: -0.10,
  timeStopSlots: 250,
  timeStopMinPnl: 0.03,
  fadeNetSol: -0.8,
  fadeMinHold: 20,
  reserveDrop: 0.25,
  nearCompleteSol: 78,
  cooldownSlots: 900,
  sellFee: 0.0125,
};

interface Trade { slot: number; sol: number; buy: boolean; user: string; price: number; }
interface Track { trades: Trade[]; created: number; cooldownUntil: number; complete: boolean; }
interface Held { entrySlot: number; entryReserve: number; peakPnl: number; }

const tracks = new Map<string, Track>();
const held = new Map<string, Held>();

function track(mint: string): Track {
  let t = tracks.get(mint);
  if (!t) { t = { trades: [], created: -1, cooldownUntil: 0, complete: false }; tracks.set(mint, t); }
  return t;
}

function ingest(batch: Batch): void {
  for (const ev of batch.events) {
    if (ev.event === 'CreateEvent') {
      track(ev.mint).created = ev.slot;
    } else if (ev.event === 'CompleteEvent') {
      track(ev.mint).complete = true;
    } else if (ev.event === 'TradeEvent') {
      const t = track(ev.mint);
      const vt = Number(ev.virtual_token_reserves);
      t.trades.push({
        slot: ev.slot,
        sol: Number(ev.sol_amount) / SOL,
        buy: ev.is_buy,
        user: ev.user,
        price: vt > 0 ? Number(ev.virtual_sol_reserves) / vt : 0,
      });
    }
  }
  // Trim old trades.
  const cut = batch.slot - 4 * P.window;
  for (const t of tracks.values()) {
    if (t.trades.length && t.trades[0].slot < cut) {
      let k = 0;
      while (k < t.trades.length && t.trades[k].slot < cut) k++;
      t.trades.splice(0, k);
    }
  }
}

interface Flow { buys: number; buyers: number; buySol: number; sellSol: number; rise: number; recentNet: number; }

function flow(t: Track, slot: number): Flow {
  const from = slot - P.window;
  const mid = slot - (P.window >> 1);
  let buys = 0, buySol = 0, sellSol = 0, first = -1, last = 0, recentNet = 0;
  const buyers = new Set<string>();
  for (const tr of t.trades) {
    if (tr.slot < from) continue;
    if (first < 0) first = tr.price;
    last = tr.price;
    if (tr.buy) { buys++; buySol += tr.sol; buyers.add(tr.user); } else sellSol += tr.sol;
    if (tr.slot >= mid) recentNet += tr.buy ? tr.sol : -tr.sol;
  }
  return { buys, buyers: buyers.size, buySol, sellSol, rise: first > 0 ? last / first - 1 : 0, recentNet };
}

function curvePrice(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves <= 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function reserveSol(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / SOL : 0;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  ingest(batch);
  const slot = batch.slot;
  const orders: OrderInput[] = [];
  const pendingMints = new Set<string>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  // ---- exits ----
  for (const mint of [...held.keys()]) if (!state.positions.has(mint) && !pendingMints.has(mint)) held.delete(mint);
  for (const [mint, h] of state.positions) {
    if (orders.length >= 16) break;
    if (h.token_amount <= 0n || pendingMints.has(mint)) continue;
    const c = state.curves.get(mint);
    if (!c || c.complete) continue;
    const t = track(mint);
    let info = held.get(mint);
    if (!info) { info = { entrySlot: slot, entryReserve: reserveSol(state, mint), peakPnl: 0 }; held.set(mint, info); }
    const value = Number(h.token_amount) * curvePrice(state, mint) * (1 - P.sellFee);
    const cost = Number(h.cost_lamports);
    const pnl = cost > 0 ? value / cost - 1 : 0;
    if (pnl > info.peakPnl) info.peakPnl = pnl;
    const f = flow(t, slot);
    const res = reserveSol(state, mint);
    const age = slot - info.entrySlot;
    const exit =
      pnl >= P.takeProfit ||
      (info.peakPnl >= P.trailArm && pnl <= info.peakPnl / 2) ||
      pnl <= P.stopLoss ||
      (age >= P.timeStopSlots && pnl < P.timeStopMinPnl) ||
      (age >= P.fadeMinHold && f.buySol - f.sellSol <= P.fadeNetSol) ||
      (info.entryReserve > 0 && res < info.entryReserve * (1 - P.reserveDrop)) ||
      res >= P.nearCompleteSol;
    if (exit) {
      orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: P.sellSlipBps });
      pendingMints.add(mint);
      t.cooldownUntil = slot + P.cooldownSlots;
    }
  }

  // ---- entries ----
  let open = state.committedPositionCount();
  let free = state.freeCashLamports();
  const cands: { mint: string; score: number }[] = [];
  for (const [mint, t] of tracks) {
    if (t.complete || t.created < 0 || slot - t.created > P.maxAgeSlots) continue;
    if (slot < t.cooldownUntil || state.positions.has(mint) || pendingMints.has(mint)) continue;
    const c = state.curves.get(mint);
    if (!c || c.complete) continue;
    const res = reserveSol(state, mint);
    if (res < P.minReserveSol || res > P.maxReserveSol) continue;
    const f = flow(t, slot);
    const tot = f.buySol + f.sellSol;
    const net = f.buySol - f.sellSol;
    if (f.buys < P.minBuys || f.buyers < P.minBuyers || tot <= 0) continue;
    if (f.buySol / tot < P.minBuyShare || net < P.minNetSol) continue;
    if (f.rise < P.minRise || f.rise > P.maxRise) continue;
    if (f.recentNet < net * 0.3) continue; // pressure must persist into the newer half
    const score = Math.min(1, (net / res) * 2) * 0.5 + Math.min(1, f.buyers / 12) * 0.5;
    cands.push({ mint, score });
  }
  cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  for (const { mint, score } of cands) {
    if (orders.length >= 16 || open >= 5) break;
    let stake = BigInt(Math.floor((P.stakeMinSol + (P.stakeMaxSol - P.stakeMinSol) * score) * SOL));
    const cap = state.maxBuyLamports(mint);
    const cashCap = (free * BigInt(Math.round(P.cashShare * 1000))) / 1000n;
    if (stake > cap) stake = cap;
    if (stake > cashCap) stake = cashCap;
    if (stake < BigInt(P.floorSol * SOL)) continue;
    orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: P.buySlipBps });
    open++;
    free -= stake;
  }
  return orders;
}

await runBot({ onBatch });
