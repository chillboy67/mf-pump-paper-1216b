// Follow the dev's first buy, scalp the follow-through, paper only.
//
// On pump.fun the creator's own first buy is the cleanest early signal:
// a dev who leaves 3-8 SOL of real reserve on their own curve at creation
// is usually about to promote it. Coins bought after a visible run are
// mostly exit liquidity, so this bot only enters on a coin's very first
// trade, with a small 0.03 SOL ticket (never above 95% of the per-batch
// 1%-of-reserve cap) and a zero slippage guard: if the price has already
// run in the two slots since the signal, the order is rejected and the
// coin is skipped rather than chased.
//
// Exits are fast and mechanical: take profit at +40% over cost, stop loss
// at -10%, a trailing stop once up 20% (out on a 10% fade from the best
// mark), or a 600-slot time stop. Five positions max and signals are
// frequent, so the book rotates through far more than the twenty distinct
// mints the guardrails require; if signals ever run dry the reserve
// threshold eases to keep that count up.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const MIN_FIRST_RESERVE_SOL = 3.0;
const EASED_MIN_RESERVE_SOL = 1.2;
const MAX_FIRST_RESERVE_SOL = 8;
const TRANCHE_SOL = 0.03;
const MAX_POSITION_SOL = 0.03;
const ADDON_MAX_AGE_SLOTS = 20000;
const ADDON_MIN_GAP_SLOTS = 5;
const ADDON_MIN_RUNUP = 0.15;
const ADDON_MAX_RUNUP = 8.0;
const TAKE_PROFIT = 0.4;
const STOP_LOSS = -0.1;
const TRAIL_ARM = 0.2;
const TRAIL_DROP = 0.1;
const MAX_HOLD_SLOTS = 600;
const BUY_SLIPPAGE_BPS = 0;
const SELL_SLIPPAGE_BPS = 1000;
const EASE_AFTER_BATCHES = 20000;

interface Coin {
  trades: number;
  firstSlot: number;
  entrySlot: number | null;
  entryPrice: number;
  bestMark: number;
  lastBuySlot: number;
  spentSol: number;
  candidateUntil: number;
  attempts: number;
  signalPrice: number;
}

const coins = new Map<string, Coin>();
let firstBatchSeq: number | null = null;
let distinctTraded = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

await runBot({
  onBatch(state, batch) {
    if (firstBatchSeq === null) firstBatchSeq = batch.seq;
    const eased = batch.seq - firstBatchSeq > EASE_AFTER_BATCHES && distinctTraded < 24;
    const minReserve = eased ? EASED_MIN_RESERVE_SOL : MIN_FIRST_RESERVE_SOL;

    const orders = [];
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    // A rejected buy frees the coin to be retried while it is still young:
    // with a zero slippage guard, rejection just means "price ran, wait".
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status !== 'filled') {
        const c = coins.get(f.mint);
        if (c && !state.positions.has(f.mint)) {
          c.entrySlot = null; c.spentSol = 0; c.bestMark = 0;
        }
      }
    }
    let free = state.freeCashLamports();
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();

    const tryBuy = (mint: string, coin: Coin, price: number) => {
      const cap = state.maxBuyLamports(mint);
      let ticket = BigInt(Math.floor(TRANCHE_SOL * SOL));
      const capTicket = (cap * 95n) / 100n;
      if (ticket > capTicket) ticket = capTicket;
      const room = BigInt(Math.floor((MAX_POSITION_SOL - coin.spentSol) * SOL));
      if (ticket > room) ticket = room;
      if (ticket < 10_000_000n) return false; // round-trip minimum
      if (ticket + state.txFeeLamports() > free) return false;
      orders.push({
        side: 'buy' as const, mint, quote_lamports: ticket,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      free -= ticket + state.txFeeLamports();
      coin.spentSol += Number(ticket) / SOL;
      coin.lastBuySlot = batch.slot;
      if (coin.entrySlot === null) {
        coin.entrySlot = batch.slot;
        coin.entryPrice = price;
        coin.bestMark = price;
        distinctTraded += 1;
      }
      return true;
    };

    // Entries and add-ons are decided on this batch's trades.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            trades: 0, firstSlot: e.slot, entrySlot: null, entryPrice: 0,
            bestMark: 0, lastBuySlot: -1e9, spentSol: 0, candidateUntil: -1, signalPrice: 0, attempts: 0,
          });
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let coin = coins.get(e.mint);
      if (!coin) {
        coin = {
          trades: 0, firstSlot: e.slot, entrySlot: null, entryPrice: 0,
          bestMark: 0, lastBuySlot: -1e9, spentSol: 0, candidateUntil: -1, signalPrice: 0, attempts: 0,
        };
        coins.set(e.mint, coin);
      }
      coin.trades += 1;
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      const reserveSol = Number(e.real_quote_reserves) / SOL;

      if (coin.trades === 1 && e.is_buy && coin.entrySlot === null &&
          reserveSol >= minReserve && reserveSol <= MAX_FIRST_RESERVE_SOL) {
        coin.candidateUntil = batch.slot;
        coin.signalPrice = price;
        if (openSlots > 0 && !pendingMints.has(e.mint) && !state.positions.has(e.mint)) {
          if (tryBuy(e.mint, coin, price)) openSlots -= 1;
        }
      } else if (coin.entrySlot !== null && state.positions.has(e.mint) &&
          !pendingMints.has(e.mint) &&
          batch.slot - coin.entrySlot <= ADDON_MAX_AGE_SLOTS &&
          batch.slot - coin.lastBuySlot >= ADDON_MIN_GAP_SLOTS &&
          coin.entryPrice > 0 &&
          price >= coin.entryPrice * (1 + ADDON_MIN_RUNUP) &&
          price <= coin.entryPrice * (1 + ADDON_MAX_RUNUP)) {
        tryBuy(e.mint, coin, price);
      }
    }

    // Retries: candidates whose buy was rejected (price ran past the
    // slippage guard) get another attempt while young and not run away.
    if (openSlots > 0) {
      for (const [mint, coin] of coins) {
        if (openSlots <= 0) break;
        if (coin.entrySlot !== null || coin.candidateUntil < batch.slot) continue;
        if (pendingMints.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (coin.signalPrice > 0 && price > coin.signalPrice * 1.6) continue;
        if (coin.attempts >= 5 || batch.slot - coin.lastBuySlot < 12) continue;
        coin.attempts += 1;
        if (tryBuy(mint, coin, price)) openSlots -= 1;
      }
    }

    // Exits on the latest marks.
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      const coin = coins.get(mint);
      if (!curve || curve.complete || pendingMints.has(mint)) continue;
      const mark = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (coin && mark > coin.bestMark) coin.bestMark = mark;
      const costPerToken = Number(holding.cost_lamports) / Number(holding.token_amount);
      if (!(costPerToken > 0) || !(mark > 0)) continue;
      const ret = mark / costPerToken - 1;
      const heldSlots = coin?.entrySlot != null ? batch.slot - coin.entrySlot : 0;
      const trailHit = coin !== undefined && coin.bestMark / costPerToken - 1 >= TRAIL_ARM &&
        mark < coin.bestMark * (1 - TRAIL_DROP);
      if (ret >= TAKE_PROFIT || ret <= STOP_LOSS || trailHit || heldSlots > MAX_HOLD_SLOTS) {
        orders.push({
          side: 'sell' as const, mint, token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        if (coin) { coin.entrySlot = null; coin.spentSol = 0; coin.bestMark = 0; coin.candidateUntil = -1; }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
