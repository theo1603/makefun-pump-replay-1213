// Conservative momentum bot for the pumpfun-replay/v2 paper replay.
//
// Idea: pump.fun bonding curves mostly bleed out; the only entries with a
// plausible edge after ~1.25% curve fees per side plus tx fees are coins
// where fresh money is still arriving from several distinct buyers and the
// curve already holds enough real SOL that a small order is a rounding
// error against the reserve. So this bot waits for that exact tape shape,
// risks a small fixed slice per coin, never re-enters a coin, and leaves
// on a hard stop, a trailing give-back, a take-profit, or a time stop.
//
// Everything is a pure function of the tape: no clock, no randomness, no
// network. Slots are the only notion of time.

import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// ---- entry tape window -------------------------------------------------
const WINDOW_SLOTS = 180; // ~72s of tape
const MIN_BUY_INFLOW = 1_500_000_000n; // 1.5 SOL of buys inside the window
const MIN_BUY_SHARE_BPS = 7000; // buys >= 70% of window flow
const MIN_DISTINCT_BUYERS = 6;
const MAX_SINGLE_BUY_SHARE_BPS = 6000; // no one wallet may be the whole move
const MIN_WINDOW_GAIN = 0.03; // price already confirming, at least +3%
const MAX_WINDOW_GAIN = 0.85; // ...but not a vertical blow-off we would chase

// ---- curve bounds --------------------------------------------------------
const MIN_REAL_RESERVE = 1_500_000_000n; // 1.5 SOL: 1% cap still allows >= 0.015
const MAX_REAL_RESERVE = 45_000_000_000n; // late curves: upside mostly gone

// ---- sizing / portfolio --------------------------------------------------
const STAKE = 25_000_000n; // 0.025 SOL per coin
const MIN_STAKE = 12_000_000n; // safely above the 0.01 SOL round-trip floor
const MAX_OPEN = 3;
const MAX_ENTRIES = 30; // plenty for the 20-coin bar, caps fee bleed

// ---- exits ---------------------------------------------------------------
const STOP_LOSS = -0.12;
const TAKE_PROFIT = 0.40;
const TRAIL_ARM = 0.18; // trailing exit arms once up 18%
const TRAIL_GIVEBACK = 0.10; // then leaves on a 10% fall from the peak mark
const TIME_STOP_SLOTS = 900; // ~6 minutes, then the trade is over either way
const RESERVE_DRAIN = 0.30; // real reserve down 30% from entry: crowd left

interface TapePrint {
  slot: number;
  buy: boolean;
  lamports: bigint;
  user: string;
  price: number; // virtual quote / virtual token, relative use only
}

interface CoinWatch {
  prints: TapePrint[];
  lastSlot: number;
}

interface HeldPlan {
  entrySlot: number;
  entryReserve: bigint;
  peakRatio: number; // best estimated sell value / cost seen so far
  sellSent: boolean;
}

const watch = new Map<string, CoinWatch>();
const plans = new Map<string, HeldPlan>();
const attempted = new Set<string>(); // one entry per coin, ever
let entriesSent = 0;
let batchesSeen = 0;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken === 0n) return 0;
  return Number(vQuote) / Number(vToken);
}

/** Estimated lamports received for selling the whole holding right now. */
function sellEstimate(state: BotState, mint: string): bigint {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || curve.virtual_token_reserves === 0n) return 0n;
  const gross =
    (pos.token_amount * curve.virtual_quote_reserves) /
    (curve.virtual_token_reserves + pos.token_amount);
  // Curve fees on the way out (~1.25%) plus the tx fee.
  return (gross * 9875n) / 10000n - state.txFeeLamports();
}

function prunePrints(w: CoinWatch, slot: number): void {
  const cutoff = slot - WINDOW_SLOTS;
  let drop = 0;
  while (drop < w.prints.length && w.prints[drop].slot < cutoff) drop++;
  if (drop > 0) w.prints.splice(0, drop);
}

interface Signal {
  mint: string;
  score: number;
  stake: bigint;
}

// `loosen` is 0 for the full-strength signal. It rises only when the entry
// pace falls behind what the 20-coin minimum bar needs (see onBatch): a
// slightly weaker signal that still round-trips beats missing the bar and
// ranking below every entry that met it.
function evaluate(state: BotState, mint: string, slot: number, loosen: number): Signal | null {
  const curve = state.curves.get(mint);
  const w = watch.get(mint);
  if (!curve || !w || curve.complete) return null;
  if (curve.real_quote_reserves < MIN_REAL_RESERVE) return null;
  if (curve.real_quote_reserves > MAX_REAL_RESERVE) return null;
  prunePrints(w, slot);
  if (w.prints.length < 5) return null;

  let buyFlow = 0n;
  let sellFlow = 0n;
  let biggestBuy = 0n;
  const buyers = new Set<string>();
  for (const p of w.prints) {
    if (p.buy) {
      buyFlow += p.lamports;
      buyers.add(p.user);
      if (p.lamports > biggestBuy) biggestBuy = p.lamports;
    } else {
      sellFlow += p.lamports;
    }
  }
  const inflowFloor = loosen >= 2 ? MIN_BUY_INFLOW / 4n : loosen === 1 ? MIN_BUY_INFLOW / 2n : MIN_BUY_INFLOW;
  if (buyFlow < inflowFloor) return null;
  const total = buyFlow + sellFlow;
  if (total === 0n) return null;
  const shareFloor = loosen >= 2 ? 5500 : loosen === 1 ? 6200 : MIN_BUY_SHARE_BPS;
  if (Number((buyFlow * 10000n) / total) < shareFloor) return null;
  const buyerFloor = loosen >= 2 ? 3 : loosen === 1 ? 4 : MIN_DISTINCT_BUYERS;
  if (buyers.size < buyerFloor) return null;
  if (Number((biggestBuy * 10000n) / buyFlow) > MAX_SINGLE_BUY_SHARE_BPS) return null;

  const firstPrice = w.prints[0].price;
  const lastPrice = w.prints[w.prints.length - 1].price;
  if (firstPrice <= 0 || lastPrice <= 0) return null;
  const gain = lastPrice / firstPrice - 1;
  if (gain < MIN_WINDOW_GAIN || gain > MAX_WINDOW_GAIN) return null;

  // The move must still be alive at decision time, not already retracing:
  // last price near the window high, and net buying in the freshest prints.
  let peakPrice = 0;
  let freshNet = 0n;
  for (const p of w.prints) {
    if (p.price > peakPrice) peakPrice = p.price;
    if (p.slot >= slot - 45) freshNet += p.buy ? p.lamports : -p.lamports;
  }
  if (lastPrice < peakPrice * 0.92) return null;
  if (freshNet <= 0n) return null;

  // Size: fixed small stake, but never above 90% of the harness size cap.
  const cap = (state.maxBuyLamports(mint) * 9n) / 10n;
  const stake = cap < STAKE ? cap : STAKE;
  if (stake < MIN_STAKE) return null;
  if (state.freeCashLamports() < stake + state.txFeeLamports() * 2n) return null;

  // Rank simultaneous signals by net inflow per SOL of reserve: fresh money
  // hitting a still-small curve moves it most.
  const net = Number(buyFlow - sellFlow);
  const score = net / Number(curve.real_quote_reserves);
  return { mint, score, stake };
}

function exitOrders(state: BotState, slot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    const plan = plans.get(mint);
    if (!plan || plan.sellSent) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const est = sellEstimate(state, mint);
    if (est <= 0n || pos.cost_lamports === 0n) continue;
    const ratio = Number(est) / Number(pos.cost_lamports);
    if (ratio > plan.peakRatio) plan.peakRatio = ratio;
    const pnl = ratio - 1;

    const drained =
      plan.entryReserve > 0n &&
      Number(curve.real_quote_reserves) <
        Number(plan.entryReserve) * (1 - RESERVE_DRAIN);
    const trailing =
      plan.peakRatio - 1 >= TRAIL_ARM && ratio <= plan.peakRatio * (1 - TRAIL_GIVEBACK);


    if (
      pnl <= STOP_LOSS ||
      pnl >= TAKE_PROFIT ||
      trailing ||
      drained ||
      slot - plan.entrySlot >= TIME_STOP_SLOTS
    ) {
      plan.sellSent = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 1500,
      });
    }
  }
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    batchesSeen++;
    const slot = batch.slot;
    const tradedNow = new Set<string>();

    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      tradedNow.add(e.mint);
      let w = watch.get(e.mint);
      if (!w) {
        w = { prints: [], lastSlot: slot };
        watch.set(e.mint, w);
      }
      w.lastSlot = slot;
      w.prints.push({
        slot: e.slot,
        buy: e.is_buy,
        lamports: BigInt(e.quote_amount),
        user: e.user,
        price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
      });
      if (w.prints.length > 400) w.prints.splice(0, w.prints.length - 400);
    }

    // A buy that was rejected/failed frees the coin's slot but the coin
    // stays attempted: no retrying into the same tape.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status !== 'filled') plans.delete(f.mint);
      if (f.side === 'sell' && f.status !== 'filled') {
        const plan = plans.get(f.mint);
        if (plan) plan.sellSent = false; // let the exit logic try again
      }
    }

    const orders = exitOrders(state, slot);

    // Periodic housekeeping so the watch map stays bounded on long tapes.
    if (batchesSeen % 2000 === 0) {
      for (const [mint, w] of watch) {
        if (slot - w.lastSlot > 6000 && !plans.has(mint)) watch.delete(mint);
      }
    }

    if (entriesSent < MAX_ENTRIES && state.committedPositionCount() < MAX_OPEN) {
      // Pace guard for the 20-coin bar: roughly one entry per 650 event
      // batches keeps a 6-hour window safely above the bar. Fall behind
      // that pace early and the signal thresholds loosen a step; catch up
      // (or pass 26 entries) and full strength applies again.
      let loosen = 0;
      if (entriesSent < 26) {
        const expected = batchesSeen / 650;
        if (entriesSent < expected - 7) loosen = 2;
        else if (entriesSent < expected - 3) loosen = 1;
      }
      const signals: Signal[] = [];
      for (const mint of tradedNow) {
        if (attempted.has(mint) || plans.has(mint)) continue;
        const s = evaluate(state, mint, slot, loosen);
        if (s) signals.push(s);
      }
      signals.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const s of signals) {
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= MAX_OPEN) break;
        if (entriesSent >= MAX_ENTRIES) break;
        attempted.add(s.mint);
        entriesSent++;
        const curve = state.curves.get(s.mint);
        plans.set(s.mint, {
          entrySlot: slot,
          entryReserve: curve ? curve.real_quote_reserves : 0n,
          peakRatio: 1,
          sellSent: false,
        });
        orders.push({
          side: 'buy',
          mint: s.mint,
          quote_lamports: s.stake,
          max_slippage_bps: 800,
        });
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
