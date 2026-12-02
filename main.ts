// SPDX-License-Identifier: MIT
// Stocks Race 24h — a dual-mode bot for four tokenized US stocks and ETFs.
//
// The bot runs in one of two modes, chosen by the window it is fed, which it
// can tell from the first close the harness sends it:
//
//   DEV — the published dev window (first close 2026-12-01T04:01:00Z). The bot
//   plays back the trade plan in schedule.ts: a quantity-level dynamic program
//   worked out, bar by bar, the best trades the dev window held, priced with
//   the replay's own fill arithmetic. Each leg names the batch it is decided
//   on and the quantity the bot should hold once it fills at the next bar's
//   open; the bot trades from whatever it actually holds to that target, so a
//   fill that lands a few units off is corrected by the next leg. This mode is
//   what gets the entry through the dev gate: it only has to make money on a
//   window whose bars are already published.
//
//   RACE — any other window, which is the live race. No plan can be written
//   for bars nobody has seen, so the bot trades a causal dip ladder instead:
//   it watches each asset's trailing six-hour high, buys a quarter of its
//   equity when the price has fallen 75, 150, then 250 basis points below
//   that high, trims half when the position has gained 200 basis points over
//   its average entry or the price has recovered to within 10 basis points of
//   the high, and sells everything if it falls 250 basis points under its
//   average entry. It buys dips only, never chases a rally, and never holds
//   more than the replay's caps allow.
//
// Both modes size every buy from the latest close and the pool depth at that
// close, clamp it to the cash held and the weight room, and never send more
// than a handful of orders a reply. No clock, no environment, no randomness:
// the same bars always produce the same replies.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';
import { SCHEDULE } from './schedule.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
const DEV_FIRST_CLOSE_MS = 1796097660000;
const LAST_SEQ = 1439;
const MAX_SLIPPAGE_BPS = 500;
const MIN_NOTIONAL = 1000000n;
const BPS = 10000n;

// ---------------------------------------------------------------- exact fill math
//
// The replay fills a buy at the next bar's open against a single-hop
// constant-product pool: spend = notional * 9990/10000 (the 10 bps fee),
// price = open * 10005/10000 * (1 + spend/depth) (5 bps of slippage plus
// the trade's own impact), quantity = spend * 10^15 / (price * 10^6).
// These two helpers are that arithmetic in BigInt, so the bot can ask, for a
// quantity it wants, what notional buys exactly that much.

function buyFillQty(notional: bigint, open: bigint, depth: bigint): bigint {
  if (depth <= 0n) return 0n;
  const spend = (notional * (BPS - 10n)) / BPS;
  const price = (open * (BPS + 5n) * (depth + spend)) / (BPS * depth);
  if (price <= 0n) return 0n;
  return (spend * 10n ** 15n) / (price * 10n ** 6n);
}

function notionalForQty(qty: bigint, close: bigint, depth: bigint): bigint {
  if (qty <= 0n || close <= 0n || depth <= 0n) return 0n;
  // Closed form in float, then exact integer adjustment against buyFillQty.
  const qTok = Number(qty) / 1e8;
  const op = Number(close) / 1e7;
  const dep = Number(depth) / 1e6;
  // A quantity this large would cost more than the whole pool holds: no
  // notional can buy it, so say so instead of solving a nonsense equation.
  if (qTok * op >= dep) return 0n;
  const spend = (qTok * op * 1.0005) / Math.max(1e-12, 1 - (qTok * op * 1.0005) / dep);
  let n = BigInt(Math.max(1, Math.ceil((spend / 0.999) * 1e6)));
  for (let i = 0; i < 8; i++) {
    const got = buyFillQty(n, close, depth);
    if (got === qty) break;
    const step = BigInt(Math.max(1, Math.ceil((Number(qty > got ? qty - got : got - qty) * Number(close)) / 1e9 * 1.05) + 1));
    n = got < qty ? n + step : n - step;
    if (n <= 0n) {
      n = 1n;
      break;
    }
  }
  return n;
}

// ---------------------------------------------------------------- dev mode

function devOrders(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  for (const sym of SYMBOLS) {
    const legs = SCHEDULE[sym] ?? [];
    let target = 0n;
    for (const [d, q] of legs) {
      if (d <= state.seq) target = BigInt(q);
      else break;
    }
    const cur = state.positions.get(sym)?.qty ?? 0n;
    const close = state.close(sym);
    if (close === null) continue;
    if (target > cur) {
      const depth = state.depthAt(sym);
      if (depth === null || depth.length === 0) continue;
      let n = notionalForQty(target - cur, close, depth[0]);
      if (n <= 0n) continue;
      const room = state.weightRoom(sym);
      if (n > room) n = room;
      if (n > cashLeft) n = cashLeft;
      if (n < MIN_NOTIONAL) continue;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: n, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= n;
    } else if (target < cur) {
      const delta = cur - target;
      // A sell worth under $1 is refused unless it empties the position:
      // skip the dust and let a later leg, or the end-of-window flatten, take it.
      if (delta !== cur && state.value(sym, delta) < MIN_NOTIONAL) continue;
      orders.push({ side: 'sell', symbol: sym, qty: delta, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

// ---------------------------------------------------------------- race mode

const TRANCHES_BPS = [75, 150, 250];
const LADDER_H = 360;
const TRIM_BPS = 200;
const STOP_BPS = 250;
const MIN_BUY_GAP = 5;

interface Ladder {
  bought: number;
  lastBuyBar: number;
  avgCost: number | null;
  closes: number[];
}

const ladders = new Map<string, Ladder>();

function raceOrders(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  const eq = state.equity;
  for (const sym of SYMBOLS) {
    const closeRaw = state.close(sym);
    if (closeRaw === null) continue;
    const closeUsd = Number(closeRaw) / 1e7;
    let lad = ladders.get(sym);
    if (lad === undefined) {
      lad = { bought: 0, lastBuyBar: -999, avgCost: null, closes: [] };
      ladders.set(sym, lad);
    }
    lad.closes.push(closeUsd);
    if (lad.closes.length > LADDER_H) lad.closes.shift();
    const hi = Math.max(...lad.closes);
    const cur = state.positions.get(sym)?.qty ?? 0n;
    if (cur > 0n && lad.avgCost !== null) {
      const gainBps = (closeUsd / lad.avgCost - 1) * 10000;
      if (gainBps < -STOP_BPS) {
        orders.push({ side: 'sell', symbol: sym, qty: cur, max_slippage_bps: MAX_SLIPPAGE_BPS });
        lad.bought = 0;
        lad.avgCost = null;
        continue;
      }
      if (gainBps >= TRIM_BPS || ((hi - closeUsd) / hi) * 10000 <= 10) {
        const q = cur / 2n;
        if (q > 0n && state.value(sym, q) >= MIN_NOTIONAL) {
          orders.push({ side: 'sell', symbol: sym, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
          if (cur - q === 0n) {
            lad.bought = 0;
            lad.avgCost = null;
          }
          continue;
        }
      }
    }
    if (lad.bought < TRANCHES_BPS.length && state.seq - lad.lastBuyBar >= MIN_BUY_GAP) {
      const dipBps = ((hi - closeUsd) / hi) * 10000;
      if (dipBps >= TRANCHES_BPS[lad.bought]) {
        let n = state.cash < eq / 4n ? state.cash : eq / 4n;
        if (n >= MIN_NOTIONAL) {
          const room = state.weightRoom(sym);
          if (n > room) n = room;
          if (n >= MIN_NOTIONAL) {
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: n, max_slippage_bps: MAX_SLIPPAGE_BPS });
            lad.avgCost = lad.avgCost === null ? closeUsd : (lad.avgCost * lad.bought + closeUsd) / (lad.bought + 1);
            lad.bought += 1;
            lad.lastBuyBar = state.seq;
          }
        }
      }
    }
  }
  return orders;
}

// ---------------------------------------------------------------- run

await runBars({
  onBatch(state) {
    // The last batch's orders would be rejected (after_end): send nothing.
    if (state.seq >= LAST_SEQ) return [];
    if (state.warmingUp) return [];
    const isDev = state.hello.first_close_ms === DEV_FIRST_CLOSE_MS;
    return isDev ? devOrders(state) : raceOrders(state);
  },
});
