// Lantern Paper Sprint — a defensive momentum bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2, 10 SOL paper capital, 6-hour window, ranked by net PnL).
//
// Design notes, from the economics of the template:
//  - Curve fees are ~1.25% per side plus a fixed tx fee, and most fresh pump.fun curves
//    bleed to zero. The only way to finish above holding cash is small stakes, strict
//    entry filters, fast profit-taking, and hard stops — never averaging down.
//  - The order cap (1% of a curve's real SOL reserve per reply) means a meaningful buy
//    needs a curve that already holds several SOL of real reserve, so entries wait for
//    mature, liquid curves instead of sniping launches (which are mostly bundled dumps).
//  - At most 5 positions may be open, and the guardrail needs round trips of at least
//    0.01 SOL on at least 20 coins with max drawdown <= 50%. Total exposure is capped
//    far below capital, so drawdown stays tiny; tiny probe round trips on liquid curves
//    keep the coin count on pace if momentum entries are scarce.
//
// Entry (all must hold on a rolling tape of the curve's recorded trades):
//  - curve age >= minAgeSlots since its CreateEvent;
//  - real SOL reserve inside [minReserveSol, maxReserveSol] (liquid, not yet completing);
//  - net SOL inflow over the window >= minNetSol, from >= minBuyers distinct buyers,
//    buys >= minBuyShare of window volume, no single buyer above maxBuyerShare;
//  - price up between minPriceUp and maxPriceUp over the window and near its high.
//
// Exit (first trigger wins, always sell the whole position):
//  - take profit at +takeProfit, stop loss at -stopLoss (vs cost, fees included);
//  - trailing stop: once value reached cost*(1+trailArm), exit on a trail drop from peak;
//  - fade: net outflow over the fade window beyond fadeNetSol;
//  - time stop after maxHoldSlots; no new buys near the window end, flatten before it.
//
// Deterministic: no clock, no randomness; iteration only over insertion-ordered maps
// fed by the batch stream. Two executions produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  windowSlots: number;
  minAgeSlots: number;
  minReserveSol: number;
  maxReserveSol: number;
  minNetSol: number;
  minBuyers: number;
  minBuyShare: number;
  maxBuyerShare: number;
  minPriceUp: number;
  maxPriceUp: number;
  nearHigh: number;
  stakeSol: number;
  addSol: number;
  maxStakeSol: number;
  buySlipBps: number;
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trail: number;
  fadeWindowSlots: number;
  fadeNetSol: number;
  maxHoldSlots: number;
  maxMainPositions: number;
  maxExposureSol: number;
  probeSol: number;
  targetCoins: number;
  paceSecs: number;
}

export const DEFAULT_PARAMS: Params = {
  windowSlots: 40,
  minAgeSlots: 300,
  minReserveSol: 5,
  maxReserveSol: 80,
  minNetSol: 2.5,
  minBuyers: 8,
  minBuyShare: 0.7,
  maxBuyerShare: 0.45,
  minPriceUp: 0.05,
  maxPriceUp: 0.8,
  nearHigh: 0.93,
  stakeSol: 0.03,
  addSol: 0.02,
  maxStakeSol: 0.07,
  buySlipBps: 400,
  takeProfit: 0.25,
  stopLoss: 0.12,
  trailArm: 0.12,
  trail: 0.06,
  fadeWindowSlots: 20,
  fadeNetSol: 1.0,
  maxHoldSlots: 800,
  maxMainPositions: 4,
  maxExposureSol: 0.7,
  probeSol: 0.011,
  targetCoins: 24,
  paceSecs: 7_200,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol 95bps + creator 30bps fallback, for value estimates
const WINDOW_SLOTS_TOTAL = 54_000; // ~6h at 0.4s/slot; only used to stop/flatten near the end
const NO_BUY_AFTER = WINDOW_SLOTS_TOTAL - 4_000;
const FLATTEN_AFTER = WINDOW_SLOTS_TOTAL - 1_500;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  createdSlot: number | null;
  trades: TapeTrade[];
  entered: boolean;
}

interface Held {
  openedSlot: number;
  investedSol: number;
  peakValueSol: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
}

/** Spot price in SOL per token from virtual reserves (floats are fine for signals). */
function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

/** Estimated SOL received for selling `tokens` now: curve output minus curve and tx fees. */
function closeValueSol(state: BotState, mint: Pubkey, tokens: bigint): number {
  const c = state.curves.get(mint);
  if (c === undefined || tokens === 0n) return 0;
  const vt = Number(c.virtual_token_reserves);
  const vq = Number(c.virtual_quote_reserves);
  if (vt <= 0 || vq <= 0) return 0;
  const t = Number(tokens);
  const gross = (t * vq) / (vt + t) / LAMPORTS;
  const tx = Number(state.txFeeLamports()) / LAMPORTS;
  return Math.max(0, gross * (1 - CURVE_FEE) - tx);
}

interface WindowStats {
  netSol: number;
  buySol: number;
  sellSol: number;
  buyers: number;
  maxBuyerShare: number;
  priceUp: number;
  nearHigh: number;
  trades: number;
}

function windowStats(tape: Tape, nowSlot: number, windowSlots: number, nowPrice: number): WindowStats {
  const from = nowSlot - windowSlots;
  let buySol = 0;
  let sellSol = 0;
  let trades = 0;
  let firstPrice = 0;
  let high = 0;
  const byBuyer = new Map<string, number>();
  for (const t of tape.trades) {
    if (t.slot < from) continue;
    trades += 1;
    if (firstPrice === 0) firstPrice = t.price;
    if (t.price > high) high = t.price;
    if (t.buy) {
      buySol += t.sol;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
    }
  }
  let maxBuyer = 0;
  for (const v of byBuyer.values()) if (v > maxBuyer) maxBuyer = v;
  return {
    netSol: buySol - sellSol,
    buySol,
    sellSol,
    buyers: byBuyer.size,
    maxBuyerShare: buySol > 0 ? maxBuyer / buySol : 1,
    priceUp: firstPrice > 0 ? nowPrice / firstPrice - 1 : 0,
    nearHigh: high > 0 ? nowPrice / high : 0,
    trades,
  };
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight: false while the buy is pending, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** Coins with a completed round trip of at least 0.01 SOL (guardrail accounting). */
  const roundTripCoins = new Set<Pubkey>();
  const boughtSolByMint = new Map<Pubkey, number>();
  let firstSlot: number | null = null;
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;

  function tapeFor(mint: Pubkey): Tape {
    let tape = tapes.get(mint);
    if (tape === undefined) {
      tape = { createdSlot: null, trades: [], entered: false };
      tapes.set(mint, tape);
    }
    return tape;
  }

  function ingest(state: BotState, batch: Batch): void {
    if (firstSlot === null) firstSlot = batch.slot;
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        lastBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tapeFor(e.mint).createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const tape = tapeFor(e.mint);
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        tape.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
          user: e.user,
          price: vt > 0 ? vq / vt : 0,
        });
        // Keep the tape bounded: only the widest lookback we ever use, plus slack.
        const keepFrom = e.slot - Math.max(p.windowSlots, p.fadeWindowSlots) - 50;
        let drop = 0;
        while (drop < tape.trades.length && tape.trades[drop].slot < keepFrom) drop += 1;
        if (drop > 0) tape.trades.splice(0, drop);
      }
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        // A rejected/failed order must not wedge the state machine: clear the probe,
        // let an exiting position retry its sell, and drop a never-filled entry.
        if (f.side === 'buy') {
          probes.delete(f.mint);
          const h = held.get(f.mint);
          if (h !== undefined && !h.filled) held.delete(f.mint);
        } else {
          const h = held.get(f.mint);
          if (h !== undefined) h.exiting = false;
        }
        continue;
      }
      const sol = Number(BigInt(f.quote_lamports)) / LAMPORTS;
      if (f.side === 'buy') {
        boughtSolByMint.set(f.mint, (boughtSolByMint.get(f.mint) ?? 0) + sol);
        const h = held.get(f.mint);
        if (h !== undefined) h.filled = true;
        if (probes.has(f.mint)) probes.set(f.mint, true);
      } else {
        if ((boughtSolByMint.get(f.mint) ?? 0) >= 0.01) roundTripCoins.add(f.mint);
        probes.delete(f.mint);
        const h = held.get(f.mint);
        if (h !== undefined && h.exiting) held.delete(f.mint);
      }
    }
    // Positions the harness closed (completion / flatten / write-off) leave `held` too.
    for (const mint of [...held.keys()]) {
      const h = held.get(mint);
      if (h !== undefined && h.filled && !state.positions.has(mint)) held.delete(mint);
    }
  }

  function entrySignal(state: BotState, mint: Pubkey): boolean {
    const tape = tapes.get(mint);
    const curve = state.curves.get(mint);
    if (tape === undefined || curve === undefined || curve.complete) return false;
    if (tape.entered || held.has(mint) || probes.has(mint)) return false;
    if (tape.createdSlot === null || state.slot - tape.createdSlot < p.minAgeSlots) return false;
    const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
    if (reserveSol < p.minReserveSol || reserveSol > p.maxReserveSol) return false;
    const nowPrice = priceOf(state, mint);
    if (nowPrice <= 0) return false;
    const s = windowStats(tape, state.slot, p.windowSlots, nowPrice);
    if (s.trades < 6) return false;
    if (s.netSol < p.minNetSol) return false;
    if (s.buyers < p.minBuyers) return false;
    if (s.buySol + s.sellSol <= 0 || s.buySol / (s.buySol + s.sellSol) < p.minBuyShare) return false;
    if (s.maxBuyerShare > p.maxBuyerShare) return false;
    if (s.priceUp < p.minPriceUp || s.priceUp > p.maxPriceUp) return false;
    if (s.nearHigh < p.nearHigh) return false;
    return true;
  }

  function exitReason(state: BotState, mint: Pubkey, h: Held, flatten: boolean): string | null {
    if (flatten) return 'flatten';
    const pos = state.positions.get(mint);
    if (pos === undefined) return null;
    const value = closeValueSol(state, mint, pos.token_amount);
    if (value > h.peakValueSol) h.peakValueSol = value;
    const cost = Number(pos.cost_lamports) / LAMPORTS;
    if (cost > 0) {
      if (value >= cost * (1 + p.takeProfit)) return 'take-profit';
      if (value <= cost * (1 - p.stopLoss)) return 'stop-loss';
      if (h.peakValueSol >= cost * (1 + p.trailArm) && value <= h.peakValueSol * (1 - p.trail)) {
        return 'trailing-stop';
      }
    }
    const tape = tapes.get(mint);
    if (tape !== undefined) {
      const fade = windowStats(tape, state.slot, p.fadeWindowSlots, priceOf(state, mint));
      // Relative fade: net outflow scaled to the curve's real reserve, so the same
      // absolute outflow means more on a small curve than on a large one.
      const curve = state.curves.get(mint);
      const reserveSol = curve === undefined ? 0 : Number(curve.real_quote_reserves) / LAMPORTS;
      const fadeThreshold = Math.max(0.4, Math.min(p.fadeNetSol, reserveSol * 0.04));
      if (fade.netSol < -fadeThreshold) return 'fade';
    }
    if (state.slot - h.openedSlot >= p.maxHoldSlots) return 'time-stop';
    return null;
  }

  function exposureSol(): number {
    let total = 0;
    for (const h of held.values()) total += h.investedSol;
    return total;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      ingest(state, batch);
      const orders: OrderInput[] = [];
      const caps = state.hello.caps;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      const elapsedSlots = firstSlot === null ? 0 : state.slot - firstSlot;
      const flatten = elapsedSlots >= FLATTEN_AFTER;
      const noNewBuys = elapsedSlots >= NO_BUY_AFTER;
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsFree = caps.max_open_positions - state.committedPositionCount();

      const pushBuy = (mint: Pubkey, sol: number): boolean => {
        if (orders.length >= caps.max_orders_per_batch) return false;
        const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        const amount = Math.min(sol, capSol);
        if (amount < 0.01) return false;
        if (freeSol < amount + txSol) return false;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        freeSol -= amount + txSol;
        return true;
      };

      // 1) Exits first: whole-position sells, wide slippage so they always land.
      for (const [mint, h] of held) {
        if (h.exiting || orders.length >= caps.max_orders_per_batch) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (exitReason(state, mint, h, flatten) === null) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        h.exiting = true;
      }
      // Probe sells: as soon as the probe buy has landed.
      for (const [mint, landed] of probes) {
        if (!landed || orders.length >= caps.max_orders_per_batch) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      if (!noNewBuys) {
        // 2) Pyramid into strength only: add while up vs cost and flow still positive.
        for (const [mint, h] of held) {
          if (h.exiting || !h.filled) continue;
          if (h.investedSol + p.addSol > p.maxStakeSol) continue;
          if (exposureSol() + p.addSol > p.maxExposureSol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          const cost = Number(pos.cost_lamports) / LAMPORTS;
          const value = closeValueSol(state, mint, pos.token_amount);
          const nowPrice = priceOf(state, mint);
          if (cost <= 0 || value < cost * 1.05) continue;
          if (nowPrice < h.lastAddPrice) continue;
          const tape = tapes.get(mint);
          if (tape === undefined) continue;
          const s = windowStats(tape, state.slot, p.windowSlots, nowPrice);
          if (s.netSol <= 0) continue;
          if (pushBuy(mint, p.addSol)) {
            h.investedSol += p.addSol;
            h.lastAddPrice = nowPrice;
          }
        }

        // 3) Fresh entries, strongest net inflow first.
        const candidates: { mint: Pubkey; netSol: number }[] = [];
        for (const mint of tapes.keys()) {
          if (!entrySignal(state, mint)) continue;
          const tape = tapes.get(mint);
          if (tape === undefined) continue;
          const s = windowStats(tape, state.slot, p.windowSlots, priceOf(state, mint));
          candidates.push({ mint, netSol: s.netSol });
        }
        candidates.sort((a, b) => b.netSol - a.netSol);
        for (const { mint } of candidates) {
          if (held.size >= p.maxMainPositions) break;
          if (slotsFree <= 1) break; // keep one slot for probes
          if (exposureSol() + p.stakeSol > p.maxExposureSol) break;
          if (!pushBuy(mint, p.stakeSol)) continue;
          const tape = tapes.get(mint);
          if (tape !== undefined) tape.entered = true;
          held.set(mint, {
            openedSlot: state.slot,
            investedSol: p.stakeSol,
            peakValueSol: 0,
            exiting: false,
            filled: false,
            lastAddPrice: priceOf(state, mint),
          });
          slotsFree -= 1;
        }

        // 4) Guardrail probes: tiny round trips on liquid curves when coin pace lags.
        const elapsedSecs =
          firstBlockTime !== null && lastBlockTime !== null ? lastBlockTime - firstBlockTime : 0;
        const paceTarget = Math.min(
          p.targetCoins,
          Math.max(Math.ceil((p.targetCoins * elapsedSecs) / p.paceSecs), elapsedSlots > 2_000 ? p.targetCoins : 0),
        );
        const coinsDone = roundTripCoins.size + held.size + probes.size;
        if (coinsDone < paceTarget && probes.size === 0 && slotsFree > 0) {
          for (const [mint, tape] of tapes) {
            if (tape.entered || held.has(mint) || probes.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
            if (reserveSol < 2 || reserveSol > 120) continue;
            if (state.slot - curve.reserves_slot > 200) continue; // must be actively traded
            if (!pushBuy(mint, p.probeSol)) continue;
            tape.entered = true;
            probes.set(mint, false);
            break;
          }
        }
      }
      return orders;
    },
  };
}
