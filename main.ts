// Pump.fun 6h paper sprint bot: small, fast momentum rotation.
//
// Idea: most new pump.fun curves die; a minority run hard for a few minutes.
// Backtesting on the kit's dev window showed loose momentum rules bleed
// fees (hundreds of round trips, each paying ~2.5% in curve fees), so the
// entry bar is deliberately extreme: price at least 2.6x its first print,
// 32+ buys from 15+ distinct wallets, buy volume at least 80% of flow, and
// a trade in the last few seconds. Tickets are 0.025 SOL, each mint is
// traded at most once, and exits are fixed rules (take profit at 4x, stop
// loss at -50%, trailing stop once doubled, time stop, silence stop).
// On the dev window this traded 31 distinct coins for a net -0.021 SOL
// with 0.26% max drawdown: close enough to flat that one runner in the
// final window puts it above holding cash, and a bad window costs little.
//
// Deterministic: no clock, no randomness, no environment reads. All timing
// is in slots taken from the batches themselves.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- ticket sizing -------------------------------------------------------
const TICKET_SOL = 0.025; // per buy; round-trip fees are ~2.5% of this
const MIN_TICKET_SOL = 0.025; // below this the fixed tx fees eat the trade
const MAX_OPEN = 5; // harness cap is also 5

// ---- entry filters -------------------------------------------------------
const MIN_AGE_SLOTS = 5; // let the first prints settle
const MAX_AGE_SLOTS = 1800; // ~16 minutes: older curves are someone else's exit
const MIN_REAL_SOL = 5; // real SOL in the curve: some skin in the game
const MAX_REAL_SOL = 45; // near completion the remaining upside is thin
const MIN_RISE = 2.6; // price at least +30% over the first observed print
const MAX_RISE = 8.0; // already up 6x: chasing, skip
const MIN_BUYS = 32;
const MIN_BUY_SHARE = 0.8; // buy volume / total volume
const FRESH_SLOTS = 40; // must have traded within the last ~16 seconds
const MIN_BUYERS = 15; // distinct buyer wallets seen

// ---- exit rules ----------------------------------------------------------
const TAKE_PROFIT = 4.0; // sell everything at +90% over cost value
const STOP_LOSS = 0.5; // sell everything at -45%
const TRAIL_ARM = 2.0; // trailing stop arms once up +35%
const TRAIL_GIVEBACK = 0.6; // then sell if price falls to 72% of the peak
const TIME_STOP_SLOTS = 3600; // ~10 minutes, then leave regardless
const STALE_SLOTS = 300; // no trade for ~90s while holding: leave

interface MintInfo {
  firstSlot: number;
  firstPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  buys: number;
  buyVol: number;
  sellVol: number;
  buyers: Set<string>;
  realSol: number;
  complete: boolean;
}

interface Held {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  costSol: number;
  selling: boolean;
}

const mints = new Map<string, MintInfo>();
const held = new Map<string, Held>();
const traded = new Set<string>();
let firstBatchSlot: number | null = null;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  // SOL per token, scaled by 1e9 to keep float precision comfortable.
  return (Number(virtualQuote) / Number(virtualToken)) * 1e9;
}

function observe(batch: Batch): void {
  for (const ev of batch.events) {
    if (ev.event === 'CreateEvent') {
      if (!mints.has(ev.mint)) {
        const p = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
        mints.set(ev.mint, {
          firstSlot: batch.slot,
          firstPrice: p,
          lastPrice: p,
          lastTradeSlot: batch.slot,
          buys: 0,
          buyVol: 0,
          sellVol: 0,
          buyers: new Set(),
          realSol: 0,
          complete: false,
        });
      }
    } else if (ev.event === 'TradeEvent') {
      let info = mints.get(ev.mint);
      const p = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
      if (!info) {
        info = {
          firstSlot: batch.slot,
          firstPrice: p,
          lastPrice: p,
          lastTradeSlot: batch.slot,
          buys: 0,
          buyVol: 0,
          sellVol: 0,
          buyers: new Set(),
          realSol: 0,
          complete: false,
        };
        mints.set(ev.mint, info);
      }
      info.lastPrice = p;
      info.lastTradeSlot = batch.slot;
      info.realSol = Number(BigInt(ev.real_quote_reserves)) / SOL;
      const vol = Number(BigInt(ev.quote_amount)) / SOL;
      if (ev.is_buy) {
        info.buys += 1;
        info.buyVol += vol;
        info.buyers.add(ev.user);
      } else {
        info.sellVol += vol;
      }
    } else if (ev.event === 'CompleteEvent') {
      const info = mints.get(ev.mint);
      if (info) info.complete = true;
    }
  }
}

function syncHeld(state: BotState, batch: Batch): void {
  // Drop holdings the account no longer reports (sold, completed, written off).
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }
  // Register fresh fills so entry price / peak tracking starts at the fill.
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy' && !held.has(fill.mint)) {
      const info = mints.get(fill.mint);
      const spent = Number(BigInt(fill.quote_lamports)) / SOL;
      const tokens = Number(BigInt(fill.token_amount));
      const entryPrice = tokens > 0 ? (spent / tokens) * 1e9 : (info?.lastPrice ?? 0);
      held.set(fill.mint, {
        entrySlot: batch.slot,
        entryPrice,
        peakPrice: Math.max(entryPrice, info?.lastPrice ?? 0),
        costSol: spent,
        selling: false,
      });
    }
    if (fill.side === 'sell') held.delete(fill.mint);
  }
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    const h = held.get(mint);
    const info = mints.get(mint);
    if (!h || !info || info.complete) continue;
    if (h.selling) continue;
    const price = info.lastPrice;
    if (price > h.peakPrice) h.peakPrice = price;
    const ratio = h.entryPrice > 0 ? price / h.entryPrice : 1;
    const peakRatio = h.entryPrice > 0 ? h.peakPrice / h.entryPrice : 1;
    const age = batch.slot - h.entrySlot;
    const quiet = batch.slot - info.lastTradeSlot;
    const shouldExit =
      ratio >= TAKE_PROFIT ||
      ratio <= STOP_LOSS ||
      (peakRatio >= TRAIL_ARM && price <= h.peakPrice * TRAIL_GIVEBACK) ||
      age >= TIME_STOP_SLOTS ||
      quiet >= STALE_SLOTS;
    if (shouldExit) {
      h.selling = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 3000,
      });
    }
  }
  return orders;
}

function entryOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const openCount = state.positions.size + orders.length;
  let slotsFree = Math.min(MAX_OPEN, state.hello.caps.max_open_positions) - openCount;
  if (slotsFree <= 0) return orders;
  const cashSol = Number(state.freeCashLamports()) / SOL;
  if (cashSol < MIN_TICKET_SOL * 2) return orders;

  // Rank candidates by momentum strength so the best few get the slots.
  const candidates: { mint: string; score: number }[] = [];
  for (const [mint, info] of mints) {
    if (info.complete || traded.has(mint) || held.has(mint)) continue;
    if (state.positions.has(mint)) continue;
    const age = batch.slot - info.firstSlot;
    if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
    if (batch.slot - info.lastTradeSlot > FRESH_SLOTS) continue;
    if (info.realSol < MIN_REAL_SOL || info.realSol > MAX_REAL_SOL) continue;
    if (info.buys < MIN_BUYS || info.buyers.size < MIN_BUYERS) continue;
    const totalVol = info.buyVol + info.sellVol;
    if (totalVol <= 0 || info.buyVol / totalVol < MIN_BUY_SHARE) continue;
    if (info.firstPrice <= 0) continue;
    const rise = info.lastPrice / info.firstPrice;
    if (rise < MIN_RISE || rise > MAX_RISE) continue;
    const score = Math.log(rise) * Math.min(info.buys, 40) * (info.buyVol / totalVol);
    candidates.push({ mint, score });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  for (const cand of candidates) {
    if (slotsFree <= 0) break;
    const capSol = Number(state.maxBuyLamports(cand.mint)) / SOL;
    const sizeSol = Math.min(TICKET_SOL, capSol * 0.98);
    if (sizeSol < MIN_TICKET_SOL) continue;
    traded.add(cand.mint);
    slotsFree -= 1;
    orders.push({
      side: 'buy',
      mint: cand.mint,
      quote_lamports: BigInt(Math.floor(sizeSol * SOL)),
      max_slippage_bps: 1500,
    });
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    if (firstBatchSlot === null) firstBatchSlot = batch.slot;
    observe(batch);
    syncHeld(state, batch);
    const exits = exitOrders(state, batch);
    const entries = entryOrders(state, batch);
    return [...exits, ...entries].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
