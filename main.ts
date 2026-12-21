// Pump.fun 6H paper sprint bot: momentum entries on fresh bonding curves,
// pyramiding into strength, laddered take-profit plus a trailing stop.
// Deterministic: decisions use only batch data, never the clock or randomness.

import { runBot } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const MAX_POSITIONS = 5;
const BASE_SIZE = 0.5 * SOL;
const MAX_SIZE = 0.9 * SOL;
const MIN_SIZE = 0.015 * SOL;

const coins = new Map();
const held = new Map();
const boughtMints = new Set();
let lastBuySlot = 0;
let startSlot = -1;

function priceOf(curve) {
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  return vt > 0 ? vq / vt : 0;
}

function coinInfo(mint, slot) {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      firstSlot: slot,
      firstPrice: 0,
      prices: [],
      buyFlow: 0,
      sellFlow: 0,
      trades: 0,
      lastTradeSlot: slot,
      entries: 0,
      cooldownUntil: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function trackEvents(batch) {
  for (const ev of batch.events) {
    if (ev.event === 'CreateEvent') {
      const c = coinInfo(ev.mint, batch.slot);
      const vt = Number(ev.virtual_token_reserves);
      const vq = Number(ev.virtual_quote_reserves);
      if (vt > 0 && c.firstPrice === 0) c.firstPrice = vq / vt;
    } else if (ev.event === 'TradeEvent') {
      const c = coinInfo(ev.mint, batch.slot);
      const vt = Number(ev.virtual_token_reserves);
      const vq = Number(ev.virtual_quote_reserves);
      const p = vt > 0 ? vq / vt : 0;
      if (c.firstPrice === 0 && p > 0) c.firstPrice = p;
      if (p > 0) {
        c.prices.push(p);
        if (c.prices.length > 48) c.prices.shift();
      }
      const vol = Number(ev.quote_amount) / SOL;
      c.buyFlow *= 0.92;
      c.sellFlow *= 0.92;
      if (ev.is_buy) c.buyFlow += vol;
      else c.sellFlow += vol;
      c.trades += 1;
      c.lastTradeSlot = batch.slot;
    }
  }
  for (const fill of batch.fills) {
    if (fill.status === 'filled' && fill.side === 'buy') boughtMints.add(fill.mint);
  }
}

function momentum(c, back) {
  const n = c.prices.length;
  if (n < 2) return 0;
  const ref = c.prices[Math.max(0, n - 1 - back)];
  return ref > 0 ? c.prices[n - 1] / ref - 1 : 0;
}

function entrySignal(c, curve, slot, relaxed) {
  // Reversion: an established curve that dipped hard from its recent peak
  // and is turning back up with buy flow returning. Chasing fresh pumps
  // bought tops; buying the dip pays the curve fee once for a bounce.
  const realSol = Number(curve.real_quote_reserves) / SOL;
  if (realSol < 15 || realSol > 70) return 0;
  if (c.trades < 40) return 0;
  if (slot - c.firstSlot > 30000) return 0;
  if (slot < c.cooldownUntil || c.entries >= 3) return 0;
  const p = priceOf(curve);
  if (p <= 0 || c.firstPrice <= 0) return 0;
  if (p / c.firstPrice > 6) return 0;
  let peak = 0;
  for (const x of c.prices) if (x > peak) peak = x;
  if (peak <= 0) return 0;
  const dip = p / peak - 1;
  const momShort = momentum(c, 7);
  const flowRatio = c.buyFlow / Math.max(0.001, c.sellFlow);
  const needDip = relaxed ? -0.2 : -0.45;
  const needShort = relaxed ? 0.0 : 0.02;
  const needFlow = relaxed ? 1.2 : 1.8;
  if (dip > needDip || momShort < needShort || flowRatio < needFlow) return 0;
  return Math.min(1, -dip * 2) + Math.min(1, flowRatio / 4);
}

function buySize(strength, curve) {
  const cap = Math.floor(Number(curve.real_quote_reserves) * 0.009);
  let size = Math.floor(BASE_SIZE * (0.8 + strength));
  size = Math.min(size, MAX_SIZE, cap);
  return size >= MIN_SIZE ? size : 0;
}

await runBot({
  onBatch(state, batch) {
    if (startSlot < 0) startSlot = batch.slot;
    trackEvents(batch);
    const orders = [];
    const slot = batch.slot;

    const pendingBuys = new Set();
    const pendingSells = new Set();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
      else pendingSells.add(p.order.mint);
    }

    // exits first
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pendingSells.has(mint)) continue;
      const p = priceOf(curve);
      if (p <= 0 || pos.token_amount === 0n) continue;
      const avg = Number(pos.cost_lamports) / Number(pos.token_amount);
      const gain = avg > 0 ? p / avg - 1 : 0;
      let h = held.get(mint);
      if (!h) {
        h = { since: slot, peak: gain, tookHalf: false, adds: 0 };
        held.set(mint, h);
      }
      if (gain > h.peak) h.peak = gain;
      const c = coins.get(mint);
      const quiet = c ? slot - c.lastTradeSlot : 0;
      const age = slot - h.since;
      let sellAll = false;
      if (gain <= -0.18) sellAll = true;
      else if (h.peak > 0.12 && gain < (1 + h.peak) * 0.88 - 1) sellAll = true;
      else if (age > 3000 && gain < 0.03) sellAll = true;
      else if (age > 9000 && gain < 0.3) sellAll = true;
      else if (quiet > 1000) sellAll = true;
      if (sellAll) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 1500 });
        held.delete(mint);
        if (c) c.cooldownUntil = slot + 300;
        continue;
      }
      if (!h.tookHalf && gain >= 0.25) {
        h.tookHalf = true;
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount / 2n,
          max_slippage_bps: 1200,
        });
        continue;
      }
      // pyramid into strength once
      if (h.adds < 1 && gain >= 0.2 && c && momentum(c, 7) >= 0.03 && !pendingBuys.has(mint)) {
        const size = buySize(0.4, curve);
        if (size > 0 && Number(state.cash) > size * 2) {
          h.adds += 1;
          orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: 800 });
        }
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingBuys.has(mint)) held.delete(mint);
    }

    // entries
    const openCount = state.positions.size + pendingBuys.size;
    if (openCount < MAX_POSITIONS && orders.length < 14 && slot - lastBuySlot >= 300) {
      const elapsed = slot - startSlot;
      const relaxed =
        (elapsed > 30000 && boughtMints.size < 22) || slot - lastBuySlot > 5000;
      const candidates = [];
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint) || pendingBuys.has(mint)) continue;
        const c = coins.get(mint);
        if (!c) continue;
        const strength = entrySignal(c, curve, slot, relaxed);
        if (strength > 0) candidates.push({ mint, curve, c, strength });
      }
      // Prefer coins never traded before: the guardrail wants round trips on
      // at least 20 distinct mints, so fresh mints outrank re-entries.
      candidates.sort((a, b) => {
        const freshA = boughtMints.has(a.mint) ? 0 : 1;
        const freshB = boughtMints.has(b.mint) ? 0 : 1;
        if (freshA !== freshB) return freshB - freshA;
        return b.strength - a.strength;
      });
      let slotsLeft = MAX_POSITIONS - openCount;
      for (const cand of candidates) {
        if (slotsLeft <= 0 || orders.length >= 14) break;
        const size = buySize(cand.strength, cand.curve);
        if (size <= 0) continue;
        if (Number(state.cash) < size * 2) break;
        cand.c.entries += 1;
        lastBuySlot = slot;
        slotsLeft -= 1;
        orders.push({ side: 'buy', mint: cand.mint, quote_lamports: size, max_slippage_bps: 800 });
      }
    }

    return orders;
  },
});
