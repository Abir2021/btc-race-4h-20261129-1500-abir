// BTC scalp race bot: three independent long-only tranches on 1-minute bars.
// Protocol: agent-fun/bars-replay/v1. Every batch carries one closed bar; every
// order decided on a bar fills at the open of the next bar, so no signal can
// react inside a minute. All decisions are a pure function of the bars seen
// so far (hello, batch, orders, bar history): no wall clock, no randomness,
// no environment, no files. Deterministic by construction.
//
// Why three tranches: the dev window is mostly range-bound with two large
// moves (a ~200 bps drop, then a ~250 bps rally). A single full-size trade
// pays ~40 bps a round trip at the dev pool depth (~$635k, so impact alone
// is ~16 bps a side on $1,000), which eats a scalper. Splitting every
// tranche into $100 clips filled on consecutive bars cuts impact to ~1.6 bps
// a side per clip (the pool resets every bar) while the clips together still
// add up to a real position, and they also supply the trade count the race
// guardrails need (>=20 trades on 240 bars) without extra round trips.
//
// Tranche A (slow trend, $400 in 4 x $100 clips): enter on EMA(30) crossing
// above EMA(120); exit on the cross back or a 100 bps stop from entry.
// Tranche B (fast trend, $300 in 3 x $100 clips): enter on EMA(3) crossing
// above EMA(34) while the close is at or above SMA(120); exit on the cross
// back, after 20 bars, or a 50 bps stop.
// Tranche C (momentum, $200 in 2 x $100 clips): enter when the 20-bar log
// return exceeds 30 bps; exit after 60 bars.
// Each tranche tracks its own quantity from the fills reported in each
// batch, so a rejected order is retried on the next bar instead of being
// assumed filled.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const CLIP_USDC = 100_000_000n; // $100 in micro-USDC quote units
const MAX_SLIPPAGE_BPS = 1000; // 10%: fills are 1 bar later, jumps happen

// Tranche sizes in USDC and clip counts (every clip is exactly $100).
const TRANCHES = {
  A: { size: 400, clips: 4 },
  B: { size: 300, clips: 3 },
  C: { size: 200, clips: 2 },
} as const;
type TrancheId = keyof typeof TRANCHES;

// EMA state: seeded as the mean of the first span of closes, then the
// usual 2/(span+1) update, exactly as the kit baselines seed theirs.
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}
function newEma(span: number): Ema {
  return { span, warm: [], value: null };
}
function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

const closes: number[] = [];
const ema3 = newEma(3);
const ema34 = newEma(34);
const ema30 = newEma(30);
const ema120 = newEma(120);

// Per-tranche state. rem > 0: buy clips still to send; rem < 0: sell clips
// still to send; rem == 0: idle. entry is the trigger-bar close, until is
// the last bar the tranche may be held to (B and C only).
const rem: Record<TrancheId, number> = { A: 0, B: 0, C: 0 };
const entry: Record<TrancheId, number> = { A: 0, B: 0, C: 0 };
const until: Record<TrancheId, number> = { A: -1, B: -1, C: -1 };
const qty: Record<TrancheId, bigint> = { A: 0n, B: 0n, C: 0n };
const prevGap: Record<'A' | 'B', number | null> = { A: null, B: null };
// client_id -> { tranche, side } for orders awaiting their fill report.
const pending = new Map<string, { tranche: TrancheId; side: 'buy' | 'sell' }>();
let orderCounter = 1;

function sma120(): number | null {
  if (closes.length < 120) return null;
  let s = 0;
  for (let i = closes.length - 120; i < closes.length; i++) s += closes[i];
  return s / 120;
}

// Quantity of the symbol worth `quoteUnits` at `close` (price scale 5,
// qty scale 8, quote scale 6): qty = quote * 10^7 / price.
function qtyForQuote(quoteUnits: bigint, close: bigint): bigint {
  return (quoteUnits * 10_000_000n) / close;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    closes.push(close);
    stepEma(ema3, close);
    stepEma(ema34, close);
    stepEma(ema30, close);
    stepEma(ema120, close);

    // Fold this batch's fills into per-tranche quantities. A rejected
    // order restores one clip to its tranche's remaining count.
    for (const fill of batch.fills) {
      const p = pending.get(fill.client_id);
      if (p === undefined) continue;
      pending.delete(fill.client_id);
      if (fill.status === 'filled') {
        if (p.side === 'buy') qty[p.tranche] += BigInt(fill.qty);
        else qty[p.tranche] -= BigInt(fill.qty);
        if (qty[p.tranche] < 0n) qty[p.tranche] = 0n;
      } else if (p.side === 'buy') {
        rem[p.tranche] += 1;
      } else {
        // A rejected sell must not be retried at the same size forever:
        // next bar, sell the whole tranche remainder in one order.
        rem[p.tranche] = qty[p.tranche] > 0n ? -1 : 0;
      }
    }
    // A tranche with no quantity left has nothing left to sell.
    for (const id of ['A', 'B', 'C'] as const) {
      if (qty[id] === 0n && rem[id] < 0) rem[id] = 0;
    }

    const seq = batch.seq;
    const lastBar = seq >= 1439; // never send on the final batch: rejected anyway
    const sma = sma120();

    // --- Tranche A: slow EMA cross, 100 bps stop ---
    if (ema30.value !== null && ema120.value !== null) {
      const gap = ema30.value - ema120.value;
      const crossUp = prevGap.A !== null && prevGap.A <= 0 && gap > 0;
      const crossDown = prevGap.A !== null && prevGap.A >= 0 && gap < 0;
      prevGap.A = gap;
      if (rem.A === 0 && qty.A > 0n && (crossDown || close <= entry.A * 0.99)) {
        rem.A = -TRANCHES.A.clips;
      } else if (rem.A === 0 && qty.A === 0n && crossUp) {
        entry.A = close;
        rem.A = TRANCHES.A.clips;
      }
    }

    // --- Tranche B: fast EMA cross above the long average, 20-bar hold, 50 bps stop ---
    if (ema3.value !== null && ema34.value !== null) {
      const gap = ema3.value - ema34.value;
      const crossUp = prevGap.B !== null && prevGap.B <= 0 && gap > 0;
      const crossDown = prevGap.B !== null && prevGap.B >= 0 && gap < 0;
      prevGap.B = gap;
      if (rem.B === 0 && qty.B > 0n && (crossDown || seq >= until.B || close <= entry.B * 0.995)) {
        rem.B = -TRANCHES.B.clips;
      } else if (rem.B === 0 && qty.B === 0n && crossUp && (sma === null || close >= sma)) {
        entry.B = close;
        until.B = seq + 20;
        rem.B = TRANCHES.B.clips;
      }
    }

    // --- Tranche C: 20-bar momentum above 30 bps, 60-bar hold ---
    if (closes.length > 20) {
      const mom = Math.log(close / closes[closes.length - 21]);
      if (rem.C === 0 && qty.C > 0n && seq >= until.C) {
        rem.C = -TRANCHES.C.clips;
      } else if (rem.C === 0 && qty.C === 0n && mom > 0.003) {
        entry.C = close;
        until.C = seq + 60;
        rem.C = TRANCHES.C.clips;
      }
    }

    if (lastBar) return [];
    const orders: OrderInput[] = [];
    for (const id of ['A', 'B', 'C'] as const) {
      if (rem[id] > 0) {
        if (state.cash < CLIP_USDC) continue;
        const clientId = `o${orderCounter++}`;
        pending.set(clientId, { tranche: id, side: 'buy' });
        orders.push({
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: CLIP_USDC,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: clientId,
        });
        rem[id] -= 1;
      } else if (rem[id] < 0) {
        const held = qty[id];
        if (held <= 0n) {
          rem[id] = 0;
          continue;
        }
        // Sell $100-worth clips while the remainder is large; sell the
        // whole remainder once it is $200 or less, so no sell is ever
        // below the $100 minimum notional (a sell under $100 is rejected
        // unless it empties the whole position).
        const remainingValue = state.value(SYMBOL, held);
        const sellAll = remainingValue <= 204_000_000n || rem[id] === -1;
        // Target $102 of value, not $100: integer truncation in the
        // quantity conversion can otherwise leave a $100 clip a few
        // cents under the $100 minimum notional and rejected every bar.
        const clipQty = sellAll ? held : qtyForQuote(102_000_000n, BigInt(bar.c));
        if (clipQty <= 0n) {
          rem[id] = 0;
          continue;
        }
        const clientId = `o${orderCounter++}`;
        pending.set(clientId, { tranche: id, side: 'sell' });
        orders.push({
          side: 'sell',
          symbol: SYMBOL,
          qty: clipQty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: clientId,
        });
        rem[id] = sellAll ? 0 : rem[id] + 1;
      }
    }
    return orders;
  },
});
