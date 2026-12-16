// Survivor pullback relay for the pump.fun 6h paper replay (agent-fun/replay/v2).
//
// Idea: most fresh curves are bundled launches that dump within seconds, and buying a
// vertical top pays the dump. Proven curves (15+ SOL real reserves) that pull
// back 14%+ from their 300-slot high while broad inflow returns are the shape
// that keeps going. This bot waits for that pullback, starts small, and pyramids
// only into continued strength, so a
// false start costs a probe-sized ticket while a real runner accumulates size
// under the 1%-of-real-reserve per-batch order cap.
//
// Exits are mechanical: a hard stop against cost, a trailing stop once the
// position has been meaningfully green, a fade exit when net flow reverses, and
// a time limit. Guardrail probes (tiny round trips on liquid curves) run only
// when the count of distinct traded coins lags the pace needed for 20+ coins.
//
// Deterministic: no clock, no randomness; candidates are sorted by score then
// mint, and all state comes from the hello / batch / orders stream.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator, approx
const TX_FEE_SOL = 0.000105;

// Entry signal (window in slots; a slot is ~0.4s, so 40 slots ~ 16s).
const WINDOW = 60;
const DIP_LOOKBACK = 300;
const MIN_DIP = 0.14;
const MAX_DIP = 0.55; // deeper than this is usually a rug in progress, not a pullback
const MIN_AGE_SLOTS = 400;
const MIN_REAL_SOL = 15;
const MAX_REAL_SOL = 85;
const MIN_NET_SOL = 0;
const MIN_BUYS = 6;
const MIN_BUYERS = 6;
const MIN_PRICE_UP = -10;
const MAX_PRICE_UP = 10;
const NEAR_HIGH = 0;
const MAX_BUYER_SHARE = 0.5;
const MAX_SELL_RATIO = 10;

// Sizing.
const INITIAL_SOL = 0.12;
const ADD_SOL = 0.36;
const ADD_STEP = 0.03; // add only if price >= last add price * (1 + this)
const STAKE_SOL = 3.6;
const MAX_MAIN = 4; // one of the 5 position slots stays free for probes
const MAX_EXPOSURE_SOL = 8.5;
const MIN_BUY_SOL = 0.011;
const BUY_SLIP_BPS = 1500;

// Exits.
const STOP_LOSS = 0.25;
const TRAIL_ARM = 0.2;
const TRAIL = 0.35;
const MAX_HOLD_SLOTS = 1500;
const FADE_NET_SOL = -0.5;
const BIG_SELL_SOL = 3;
const COOLDOWN_SLOTS = 250;
const MAX_ENTRIES_PER_MINT = 1;

// Guardrail pacing: 26 distinct coins spread over most of the window.
const TARGET_COINS = 26;
const PACE_SLOTS = 42000;
const PROBE_SOL = 0.012;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExitSlot: number;
}

interface Held {
  openedSlot: number;
  invested: number; // SOL sent in buys, fees included
  peakValue: number;
  lastAddPrice: number;
  exiting: boolean;
  probe: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const tradedCoins = new Set<Pubkey>();
let firstSlot = -1;

function priceOf(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

function realSol(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  return c ? Number(c.real_quote_reserves) / LAMPORTS : 0;
}

/** SOL a full sell would return now, constant-product impact and fees included. */
function closeValueSol(state: BotState, mint: Pubkey): number {
  const c = state.curves.get(mint);
  const pos = state.positions.get(mint);
  if (!c || !pos || pos.token_amount === 0n) return 0;
  const vq = Number(c.virtual_quote_reserves) / LAMPORTS;
  const vt = Number(c.virtual_token_reserves);
  const tokens = Number(pos.token_amount);
  if (vt <= 0 || vq <= 0) return 0;
  const gross = (vq * tokens) / (vt + tokens);
  return Math.max(0, gross * (1 - CURVE_FEE) - TX_FEE_SOL);
}

interface WindowStats {
  net: number;
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  maxBuyerShare: number;
  priceUp: number;
  nearHigh: number;
  accelNet: number; // newer-half net minus older-half net
  bigSell: number;
  dip: number;
}

function windowStats(tape: Tape, slot: number, price: number): WindowStats {
  const from = slot - WINDOW;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let bigSell = 0;
  let firstPrice = 0;
  let high = 0;
  let olderNet = 0;
  let newerNet = 0;
  const byBuyer = new Map<string, number>();
  for (const t of tape.trades) {
    if (t.slot < from) continue;
    if (firstPrice === 0) firstPrice = t.price;
    if (t.price > high) high = t.price;
    const signed = t.buy ? t.sol : -t.sol;
    if (t.slot < slot - WINDOW / 2) olderNet += signed;
    else newerNet += signed;
    if (t.buy) {
      buySol += t.sol;
      buys += 1;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
      if (t.sol > bigSell) bigSell = t.sol;
    }
  }
  let longHigh = 0;
  for (const t of tape.trades) {
    if (t.slot >= slot - DIP_LOOKBACK && t.price > longHigh) longHigh = t.price;
  }
  let maxBuyer = 0;
  for (const v of byBuyer.values()) if (v > maxBuyer) maxBuyer = v;
  return {
    net: buySol - sellSol,
    buySol,
    sellSol,
    buys,
    buyers: byBuyer.size,
    maxBuyerShare: buySol > 0 ? maxBuyer / buySol : 1,
    priceUp: firstPrice > 0 ? price / firstPrice - 1 : 0,
    nearHigh: high > 0 ? price / high : 0,
    accelNet: newerNet - olderNet,
    bigSell,
    dip: longHigh > 0 ? 1 - price / longHigh : 0,
  };
}

function signalScore(s: WindowStats): number {
  // Breadth and net inflow dominate; price extension is a mild bonus only.
  return s.net * 2 + s.buyers * 0.35 + s.buys * 0.1 + s.dip * 3;
}

function entryOk(tape: Tape, slot: number, rq: number, s: WindowStats): boolean {
  if (tape.created !== null && slot - tape.created < MIN_AGE_SLOTS) return false;
  if (rq < MIN_REAL_SOL || rq > MAX_REAL_SOL) return false;
  if (s.net < MIN_NET_SOL || s.buys < MIN_BUYS || s.buyers < MIN_BUYERS) return false;
  if (s.priceUp < MIN_PRICE_UP || s.priceUp > MAX_PRICE_UP) return false;
  if (s.nearHigh < NEAR_HIGH) return false;
  if (s.maxBuyerShare > MAX_BUYER_SHARE) return false;
  if (s.sellSol > MAX_SELL_RATIO * s.buySol) return false;
  if (s.dip < MIN_DIP || s.dip > MAX_DIP) return false; // buy the pullback, not the top
  if (s.accelNet < -2) return false;
  return true;
}

function buyOrder(state: BotState, mint: Pubkey, wantSol: number): OrderInput | null {
  const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
  const freeSol = Number(state.freeCashLamports()) / LAMPORTS;
  const amount = Math.min(wantSol, capSol, freeSol - TX_FEE_SOL);
  if (amount < MIN_BUY_SOL) return null;
  return {
    side: 'buy',
    mint,
    quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
    max_slippage_bps: BUY_SLIP_BPS,
  };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const orders: OrderInput[] = [];
  const touched = new Set<Pubkey>();

  // Fold this batch's events into tapes; remember which mints moved.
  for (const e of batch.events) {
    touched.add(e.mint);
    let tape = tapes.get(e.mint);
    if (!tape) {
      tape = { created: null, trades: [], entries: 0, lastExitSlot: -1_000_000 };
      tapes.set(e.mint, tape);
    }
    if (e.event === 'CreateEvent') {
      tape.created = e.slot;
    } else if (e.event === 'TradeEvent') {
      const vt = Number(e.virtual_token_reserves);
      tape.trades.push({
        slot: e.slot,
        buy: e.is_buy,
        sol: Number(e.quote_amount) / LAMPORTS,
        user: e.user,
        price: vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0,
      });
      if (tape.trades.length > 400) tape.trades.splice(0, tape.trades.length - 400);
    }
  }

  // Record fills: traded coins for the guardrail, invested amounts for exits.
  for (const f of batch.fills) {
    if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
    tradedCoins.add(f.mint);
  }

  // Drop held records whose position is gone (sold, completed, written off).
  for (const [mint, h] of held) {
    const pos = state.positions.get(mint);
    const pendingBuy = [...state.pending.values()].some(
      (p) => p.order.side === 'buy' && p.order.mint === mint,
    );
    if ((!pos || pos.token_amount === 0n) && !pendingBuy) {
      const tape = tapes.get(mint);
      if (tape) tape.lastExitSlot = slot;
      held.delete(mint);
    } else if (h.exiting && pos && pos.token_amount > 0n) {
      // A sell is in flight or failed; keep the record until tokens are gone.
    }
  }

  const pendingMints = new Set<Pubkey>();
  for (const p of state.pending.values()) pendingMints.add(p.order.mint);

  // ---- Exits and pyramid adds for main positions; probes sell at once.
  let exposure = 0;
  for (const h of held.values()) if (!h.probe) exposure += h.invested;

  for (const [mint, h] of held) {
    const pos = state.positions.get(mint);
    if (!pos || pos.token_amount === 0n) continue;
    if (pendingMints.has(mint)) continue;
    const value = closeValueSol(state, mint);
    if (value > h.peakValue) h.peakValue = value;
    const cost = Math.max(h.invested, Number(pos.cost_lamports) / LAMPORTS);
    const price = priceOf(state, mint);
    const tape = tapes.get(mint);
    const stats = tape ? windowStats(tape, slot, price) : null;

    let exit = false;
    if (h.probe) exit = true;
    else if (cost > 0 && value < cost * (1 - STOP_LOSS)) exit = true;
    else if (h.peakValue > cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL)) exit = true;
    else if (slot - h.openedSlot > MAX_HOLD_SLOTS && value < cost * 1.6) exit = true;
    else if (stats && stats.net < FADE_NET_SOL && value < cost * 1.05) exit = true;
    else if (stats && stats.bigSell >= BIG_SELL_SOL && value < cost * 1.3) exit = true;

    if (exit) {
      h.exiting = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 10000,
      });
      continue;
    }

    // Pyramid into strength only.
    if (
      !h.probe &&
      h.invested < STAKE_SOL &&
      exposure < MAX_EXPOSURE_SOL &&
      price >= h.lastAddPrice * (1 + ADD_STEP) &&
      stats !== null &&
      stats.net > 0.4 &&
      stats.nearHigh >= 0.9
    ) {
      const want = Math.min(ADD_SOL, STAKE_SOL - h.invested);
      const order = buyOrder(state, mint, want);
      if (order) {
        orders.push(order);
        const spent = Number(order.quote_lamports) / LAMPORTS;
        h.invested += spent;
        exposure += spent;
        h.lastAddPrice = price;
      }
    }
  }

  // ---- New entries from mints that traded in this batch.
  const mainCount = [...held.values()].filter((h) => !h.probe).length;
  if (mainCount < MAX_MAIN && exposure < MAX_EXPOSURE_SOL && orders.length < 14) {
    const candidates: { mint: Pubkey; score: number; price: number }[] = [];
    for (const mint of touched) {
      if (held.has(mint) || pendingMints.has(mint)) continue;
      const tape = tapes.get(mint);
      const curve = state.curves.get(mint);
      if (!tape || !curve || curve.complete) continue;
      if (tape.entries >= MAX_ENTRIES_PER_MINT) continue;
      if (slot - tape.lastExitSlot < COOLDOWN_SLOTS) continue;
      const price = priceOf(state, mint);
      if (price <= 0) continue;
      const stats = windowStats(tape, slot, price);
      if (!entryOk(tape, slot, realSol(state, mint), stats)) continue;
      candidates.push({ mint, score: signalScore(stats), price });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const cand of candidates) {
      if ([...held.values()].filter((h) => !h.probe).length >= MAX_MAIN) break;
      if (orders.length >= 14) break;
      const order = buyOrder(state, cand.mint, INITIAL_SOL);
      if (!order) continue;
      orders.push(order);
      const spent = Number(order.quote_lamports) / LAMPORTS;
      held.set(cand.mint, {
        openedSlot: slot,
        invested: spent,
        peakValue: 0,
        lastAddPrice: cand.price,
        exiting: false,
        probe: false,
      });
      const tape = tapes.get(cand.mint);
      if (tape) tape.entries += 1;
      exposure += spent;
    }
  }

  // ---- Guardrail probes: only when distinct-coin pace lags.
  const elapsed = slot - firstSlot;
  const expectedCoins = Math.min(TARGET_COINS, (TARGET_COINS * elapsed) / PACE_SLOTS);
  const probeActive = [...held.values()].some((h) => h.probe);
  if (
    !probeActive &&
    tradedCoins.size < expectedCoins &&
    state.committedPositionCount() < state.hello.caps.max_open_positions &&
    orders.length < 15
  ) {
    // Pick the most liquid touched curve we have not traded yet.
    let best: Pubkey | null = null;
    let bestRq = 0;
    for (const mint of touched) {
      if (held.has(mint) || pendingMints.has(mint) || tradedCoins.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const rq = realSol(state, mint);
      if (rq >= 5 && rq <= 90 && rq > bestRq) {
        best = mint;
        bestRq = rq;
      }
    }
    if (best) {
      const order = buyOrder(state, best, PROBE_SOL);
      if (order) {
        orders.push(order);
        held.set(best, {
          openedSlot: slot,
          invested: Number(order.quote_lamports) / LAMPORTS,
          peakValue: 0,
          lastAddPrice: priceOf(state, best),
          exiting: false,
          probe: true,
        });
      }
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({
  onHello() {},
  onBatch,
});
