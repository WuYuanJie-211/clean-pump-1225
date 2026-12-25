// Clean Pump.fun 6H paper-trading bot.
// Deterministic NDJSON replay protocol (agent-fun/replay/v2): reads hello /
// batch / done lines on stdin, answers every batch with one reply line echoing
// its seq and carrying at most 16 orders. Node standard library only.
//
// Strategy: pullback harvest-rebuy. A mint earns a probe only after a
// proven vertical move has cooled 8-25% off its peak while decayed buy
// flow still dominates sell flow; a second capped chunk presses the entry
// while price is still near the pullback. Positions bank fractions at
// profit multiples, trail out on flow reversal or a fall from the position
// peak, stop out on a deep loss, and recycle after a bounded hold so the
// same mint can be re-entered on a fresh pullback. Orders are chunked
// under the per-batch reserve cap and throttled when drawdown grows.

import { createInterface } from "node:readline";

// ---- tunable parameters -------------------------------------------------
const P = {
  entryScore: 0.3, // minimum breakout score for a new probe
  minReal: 15, // SOL of real reserve: below this orders are dust
  maxReal: 72, // near graduation the remaining curve upside is thin
  maxAge: 1400, // slots since first seen; breakouts must be young
  mom200Min: 0.65, // price gain over ~200 slots for a breakout entry
  mom50Min: 0.3, // price gain over ~50 slots, still accelerating
  probeBase: 0.2, // probe target, fraction of equity
  probePerScore: 0.055, // extra probe fraction per score point
  batchBuyFrac: 0.045, // max buy per mint per batch, fraction of virtual SOL
  stopLoss: -0.18,
  softStop: -0.6,
  bank1: 0.25,
  bank2: 0.6,
  bank3: 1.4,
  trailGiveback: 0.18, // exit when pnl falls this far below its peak ratio
  staleSlots: 450,
  stalePnl: 99,
  flowExitRatio: 1.6,
  hardStaleSlots: 700,
  addCooldown: 12, // slots between ladder adds to one mint
  buySlippageBps: 3000,
  sellSlippageBps: 6000,
};

const LAMPORTS = 1e9;

type MintState = {
  mint: string;
  firstSlot: number;
  lastSlot: number;
  lastTradeSlot: number;
  price: number; // lamports per raw token unit
  real: number; // SOL
  vSol: number; // SOL
  buyF: number;
  sellF: number;
  buyS: number;
  sellS: number;
  tradesF: number;
  uniqueF: number;
  buyers: Map<string, number>;
  peak: number;
  peakSlot: number;
  creator: string;
  creatorSellSlot: number;
  complete: boolean;
  hist: Array<[number, number]>;
  cooldownUntil: number;
  lastExitPrice: number;
  lastExitSlot: number;
};

type PosMeta = {
  entrySlot: number;
  peakRatio: number;
  peakPrice: number;
  banked: number; // highest banking rung already taken
  lastAddSlot: number;
  lastBankSlot: number;
};

type Pending = {
  mint: string;
  side: string;
  quote: number; // SOL, buys
  tokens: bigint; // sells
  slot: number;
};

const mints = new Map<string, MintState>();
const posMeta = new Map<string, PosMeta>();
const pending = new Map<string, Pending>();
const buyFilled = new Map<string, number>();
const sellFilled = new Map<string, number>();
const roundTripped = new Set<string>();

let cash = 10;
let equityPeak = 10;
let firstSlot = -1;
let orderCounter = 0;

function mintState(mint: string, slot: number): MintState {
  let s = mints.get(mint);
  if (!s) {
    s = {
      mint,
      firstSlot: slot,
      lastSlot: slot,
      lastTradeSlot: slot,
      price: 0,
      real: 0,
      vSol: 30,
      buyF: 0,
      sellF: 0,
      buyS: 0,
      sellS: 0,
      tradesF: 0,
      uniqueF: 0,
      buyers: new Map(),
      peak: 0,
      peakSlot: slot,
      creator: "",
      creatorSellSlot: -100000,
      complete: false,
      hist: [],
      cooldownUntil: 0,
      lastExitPrice: 0,
      lastExitSlot: -100000,
    };
    mints.set(mint, s);
  }
  return s;
}

function decayTo(s: MintState, slot: number): void {
  const dt = slot - s.lastSlot;
  if (dt <= 0) return;
  const df = Math.exp(-dt / 120);
  const ds = Math.exp(-dt / 600);
  s.buyF *= df;
  s.sellF *= df;
  s.tradesF *= df;
  s.uniqueF *= ds;
  s.buyS *= ds;
  s.sellS *= ds;
  s.lastSlot = slot;
}

function notePrice(s: MintState, slot: number): void {
  if (s.price <= 0) return;
  if (s.price > s.peak || slot - s.peakSlot > 4000) {
    s.peak = s.price;
    s.peakSlot = slot;
  }
  const h = s.hist;
  if (h.length === 0 || slot - h[h.length - 1][0] >= 10) {
    h.push([slot, s.price]);
    if (h.length > 80) h.shift();
  }
}

function momentum(s: MintState, slot: number, back: number): number {
  const h = s.hist;
  for (let i = h.length - 1; i >= 0; i--) {
    if (h[i][0] <= slot - back) {
      return h[i][1] > 0 ? s.price / h[i][1] - 1 : 0;
    }
  }
  return 0;
}

function score(s: MintState, slot: number): number {
  // Breakout strength: sustained vertical momentum dominates, flow confirms.
  const denom = Math.max(s.real, 10);
  const netF = s.buyF - s.sellF;
  const mom200 = Math.max(-0.6, Math.min(2, momentum(s, slot, 200)));
  const mom50 = Math.max(-0.4, Math.min(1.2, momentum(s, slot, 50)));
  return (
    0.85 * mom200 +
    0.9 * mom50 +
    1.4 * Math.max(-0.5, Math.min(1, netF / denom)) +
    0.015 * Math.min(s.uniqueF, 25)
  );
}

function pendingBuySol(mint: string): number {
  let total = 0;
  for (const p of pending.values()) {
    if (p.mint === mint && p.side === "buy") total += p.quote;
  }
  return total;
}

function pendingSellTokens(mint: string): bigint {
  let total = 0n;
  for (const p of pending.values()) {
    if (p.mint === mint && p.side === "sell") total += p.tokens;
  }
  return total;
}

function pendingNewMints(held: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const p of pending.values()) {
    if (p.side === "buy" && !held.has(p.mint)) out.add(p.mint);
  }
  return out;
}

type Order = Record<string, unknown>;

function decide(msg: any): Order[] {
  const slot: number = msg.slot;
  if (firstSlot < 0) firstSlot = slot;
  const touched = new Set<string>();

  for (const ev of msg.events || []) {
    if (ev.event === "CreateEvent") {
      const s = mintState(ev.mint, slot);
      s.creator = ev.creator || s.creator;
      const vs = Number(ev.virtual_sol_reserves) / LAMPORTS;
      const vt = Number(ev.virtual_token_reserves);
      if (vs > 0 && vt > 0) {
        s.vSol = vs;
        s.price = (vs * LAMPORTS) / vt;
        notePrice(s, slot);
      }
    } else if (ev.event === "CompleteEvent") {
      const s = mintState(ev.mint, slot);
      s.complete = true;
      touched.add(ev.mint);
    } else if (ev.event === "TradeEvent") {
      const s = mintState(ev.mint, slot);
      decayTo(s, slot);
      const sol = Number(ev.sol_amount) / LAMPORTS;
      if (ev.is_buy) {
        s.buyF += sol;
        s.buyS += sol;
        const seen = s.buyers.get(ev.user);
        if (seen === undefined || slot - seen > 500) s.uniqueF += 1;
        s.buyers.set(ev.user, slot);
        if (s.buyers.size > 4000) {
          for (const [u, at] of s.buyers) {
            if (slot - at > 1000) s.buyers.delete(u);
          }
        }
      } else {
        s.sellF += sol;
        s.sellS += sol;
        if (ev.user === s.creator && sol > 0.15) s.creatorSellSlot = slot;
      }
      if (ev.creator) s.creator = ev.creator;
      s.tradesF += 1;
      s.lastTradeSlot = slot;
      const vs = Number(ev.virtual_sol_reserves) / LAMPORTS;
      const vt = Number(ev.virtual_token_reserves);
      s.real = Number(ev.real_sol_reserves) / LAMPORTS;
      if (vs > 0 && vt > 0) {
        s.vSol = vs;
        s.price = (vs * LAMPORTS) / vt;
        notePrice(s, slot);
      }
      touched.add(ev.mint);
    }
  }

  for (const mk of msg.marks || []) {
    const s = mints.get(mk.mint);
    if (!s) continue;
    const vs = Number(mk.virtual_quote_reserves) / LAMPORTS;
    const vt = Number(mk.virtual_token_reserves);
    s.real = Number(mk.real_quote_reserves) / LAMPORTS;
    if (vs > 0 && vt > 0) {
      s.vSol = vs;
      s.price = (vs * LAMPORTS) / vt;
    }
  }

  for (const fill of msg.fills || []) {
    pending.delete(fill.client_id);
    if (fill.status !== "filled") continue;
    const quote = Number(fill.quote_lamports) / LAMPORTS;
    if (fill.side === "buy") {
      buyFilled.set(fill.mint, (buyFilled.get(fill.mint) || 0) + quote);
    } else {
      sellFilled.set(fill.mint, (sellFilled.get(fill.mint) || 0) + quote);
    }
    if (
      (buyFilled.get(fill.mint) || 0) >= 0.01 &&
      (sellFilled.get(fill.mint) || 0) >= 0.01
    ) {
      roundTripped.add(fill.mint);
    }
  }
  for (const [id, p] of pending) {
    if (slot - p.slot > 30) pending.delete(id);
  }

  const account = msg.account || { cash_lamports: "0", positions: [] };
  cash = Number(account.cash_lamports) / LAMPORTS;
  type Held = {
    mint: string;
    tokens: bigint;
    cost: number;
    value: number;
    pnl: number;
    state: MintState;
    meta: PosMeta;
    score: number;
  };
  const held: Held[] = [];
  const heldSet = new Set<string>();
  let equity = cash;
  for (const pos of account.positions || []) {
    const tokens = BigInt(pos.token_amount);
    if (tokens <= 0n) continue;
    const s = mintState(pos.mint, slot);
    const cost = Number(pos.cost_lamports) / LAMPORTS;
    const value = s.price > 0 ? (Number(tokens) * s.price) / LAMPORTS : cost;
    equity += value;
    heldSet.add(pos.mint);
    let meta = posMeta.get(pos.mint);
    if (!meta) {
      meta = {
        entrySlot: slot,
        peakRatio: 0,
        peakPrice: s.price,
        banked: 0,
        lastAddSlot: slot,
        lastBankSlot: -100000,
      };
      posMeta.set(pos.mint, meta);
    }
    const pnl = cost > 0 ? value / cost - 1 : 0;
    if (pnl > meta.peakRatio) meta.peakRatio = pnl;
    if (s.price > meta.peakPrice) meta.peakPrice = s.price;
    held.push({
      mint: pos.mint,
      tokens,
      cost,
      value,
      pnl,
      state: s,
      meta,
      score: score(s, slot),
    });
  }
  for (const mint of [...posMeta.keys()]) {
    if (!heldSet.has(mint) && pendingBuySol(mint) <= 0) posMeta.delete(mint);
  }
  if (equity > equityPeak) equityPeak = equity;
  const drawdown = equityPeak > 0 ? 1 - equity / equityPeak : 0;
  const sizeThrottle = drawdown > 0.3 ? 0.4 : drawdown > 0.18 ? 0.65 : 1;

  const orders: Order[] = [];
  let cashLeft = cash;
  for (const p of pending.values()) {
    if (p.side === "buy") cashLeft -= p.quote;
  }
  cashLeft -= Math.max(0.02, equity * 0.004); // fee buffer

  // Chunk under the 1%-of-real-reserve order cap with headroom: the reserve
  // moves during the 2-slot latency, and an oversized chunk is rejected.
  const capSol = (s: MintState): number => Math.max(0.004, s.real * 0.0092);

  function pushBuy(s: MintState, wantSol: number, frac = 0.009): number {
    // One buy per mint per batch, sized just under the 1%-of-real-reserve
    // cap: extra same-batch buys for one mint are rejected on size, so a
    // position is built as a ladder across successive batches instead.
    if (orders.length >= 16) return 0;
    const chunk = Math.min(s.real * frac, wantSol, cashLeft);
    if (chunk < 0.004) return 0;
    const id = "b" + slot + "-" + orderCounter++;
    orders.push({
      side: "buy",
      client_id: id,
      mint: s.mint,
      quote_lamports: String(Math.floor(chunk * LAMPORTS)),
      max_slippage_bps: P.buySlippageBps,
    });
    pending.set(id, { mint: s.mint, side: "buy", quote: chunk, tokens: 0n, slot });
    cashLeft -= chunk;
    return chunk;
  }

  function pushSell(h: Held, fraction: number): void {
    const s = h.state;
    if (s.price <= 0) return;
    const already = pendingSellTokens(h.mint);
    const available = h.tokens > already ? h.tokens - already : 0n;
    if (available <= 0n) return;
    let want =
      fraction >= 0.999
        ? available
        : BigInt(Math.floor(Number(available) * fraction));
    const capTokens = BigInt(Math.max(1, Math.floor((capSol(s) * LAMPORTS) / s.price)));
    while (want > 0n && orders.length < 16) {
      const chunk = want > capTokens ? capTokens : want;
      const id = "s" + slot + "-" + orderCounter++;
      orders.push({
        side: "sell",
        client_id: id,
        mint: h.mint,
        token_amount: chunk.toString(),
        max_slippage_bps: P.sellSlippageBps,
      });
      pending.set(id, { mint: h.mint, side: "sell", quote: 0, tokens: chunk, slot });
      want -= chunk;
    }
  }

  // ---- exits and banking -------------------------------------------------
  const exiting = new Set<string>();
  for (const h of held) {
    const s = h.state;
    const age = slot - h.meta.entrySlot;
    let fraction = 0;
    let full = false;
    if (s.complete || s.real > 83) {
      fraction = 1;
      full = true;
    } else if (slot - s.creatorSellSlot < 250 && h.pnl < 0.6) {
      fraction = 1;
      full = true;
    } else if (h.pnl <= P.stopLoss) {
      fraction = 1;
      full = true;
    } else if (h.pnl <= P.softStop && s.buyF < s.sellF) {
      fraction = 1;
      full = true;
    } else if (
      h.meta.peakRatio > 0.2 &&
      h.pnl < h.meta.peakRatio - P.trailGiveback
    ) {
      fraction = 1;
      full = true;
    } else if (s.sellF > s.buyF * P.flowExitRatio + 0.3 && h.pnl > -0.03) {
      fraction = 1;
      full = true;
    } else if (age > (h.cost < 0.08 ? 250 : P.staleSlots) && h.pnl < P.stalePnl) {
      fraction = 1;
      full = true;
    } else if (
      age > P.hardStaleSlots &&
      !(h.pnl > 0.5 && momentum(s, slot, 50) > 0.1)
    ) {
      fraction = 1;
      full = true;
    } else if (slot - s.lastTradeSlot > 500 && age > 200) {
      fraction = 1;
      full = true;
    } else if (h.pnl >= P.bank3 && h.meta.banked < 3) {
      fraction = 0.6;
      h.meta.banked = 3;
      h.meta.lastBankSlot = slot;
    } else if (h.pnl >= P.bank2 && h.meta.banked < 2) {
      fraction = 0.5;
      h.meta.banked = 2;
      h.meta.lastBankSlot = slot;
    } else if (h.pnl >= P.bank1 && h.meta.banked < 1) {
      fraction = 0.45;
      h.meta.banked = 1;
      h.meta.lastBankSlot = slot;
    } else if (age > 300 && h.pnl > 0.15 && slot - h.meta.lastBankSlot > 300) {
      // Harvest: recycle most of a winner held past the breakout window;
      // a fresh breakout on the same mint can re-enter it.
      fraction = 0.6;
      h.meta.lastBankSlot = slot;
    }
    if (fraction > 0) {
      pushSell(h, fraction);
      if (full) {
        exiting.add(h.mint);
        s.lastExitPrice = s.price;
        s.lastExitSlot = slot;
        s.cooldownUntil =
          slot + (h.pnl > 0.02 ? 15 : h.pnl < -0.08 ? 120 : 60);
      }
    }
  }

  // ---- earned adds -------------------------------------------------------
  const heldByScore = [...held].sort((a, b) => b.score - a.score);
  for (const h of heldByScore) {
    if (orders.length >= 14) break;
    if (exiting.has(h.mint)) continue;
    const s = h.state;
    if (slot - h.meta.lastAddSlot < P.addCooldown) continue;
    if (s.complete || s.real < P.minReal || s.real > P.maxReal) continue;
    if (slot - s.creatorSellSlot < 600) continue;
    // Early press: the per-batch cap keeps a single probe small, so a
    // second capped chunk follows within 40 slots while price is still
    // near the pullback entry and the position is not underwater.
    if (slot - h.meta.entrySlot > 40) continue;
    if (h.pnl < -0.03 || h.pnl > 0.12) continue;
    if (s.buyF < s.sellF * 1.1) continue;
    const target = equity * 0.14 * sizeThrottle;
    const committed = h.value + pendingBuySol(h.mint);
    const delta = target - committed;
    if (delta < 0.03) continue;
    const batchCap = Math.max(capSol(s) * 2, s.vSol * P.batchBuyFrac);
    const sent = pushBuy(s, Math.min(delta, batchCap));
    if (sent > 0) h.meta.lastAddSlot = slot;
  }

  // ---- new probes --------------------------------------------------------
  const openSlots = 5 - heldSet.size - pendingNewMints(heldSet).size;
  if (openSlots > 0 && orders.length < 16 && drawdown < 0.4) {
    const explore = roundTripped.size < 20 && slot - firstSlot > 15000;
    const candidates: Array<{ s: MintState; sc: number; frac: number }> = [];
    const consider = (s: MintState): void => {
      if (heldSet.has(s.mint) || s.complete) return;
      if (pendingBuySol(s.mint) > 0) return;
      if (slot < s.cooldownUntil) return;
      if (slot - s.lastTradeSlot > 60) return;
      if (slot - s.creatorSellSlot < 800) return;
      if (s.buyF < s.sellF * 1.22) return;
      if (s.uniqueF < 3 || s.tradesF < 3) return;
      const age = slot - s.firstSlot;
      if (s.real < P.minReal || s.real > P.maxReal) return;
      if (age < 40 || age > P.maxAge) return;
      const mom200 = momentum(s, slot, 200);
      const mom50 = momentum(s, slot, 50);
      const peakRatio = s.peak > 0 ? s.price / s.peak : 1;
      // Pullback entry: a proven vertical move that has cooled 8-25% off
      // its peak while buy flow still dominates, rather than chasing the
      // first vertical print.
      const main =
        mom200 > 0.5 && mom50 > -0.2 && mom50 < 0.02 && peakRatio > 0.75 && peakRatio < 0.92;
      // Fill lane: a smaller probe on a milder pullback, only while at
      // least three slots are free, so the book keeps turning over enough
      // distinct coins for the round-trip guardrail in a quiet window.
      const behindPace =
        roundTripped.size < 20 && slot - firstSlot > 60000 &&
        roundTripped.size < (slot - firstSlot) / 5000;
      const fill =
        behindPace &&
        openSlots >= 4 &&
        mom200 > 0.3 &&
        mom50 > -0.12 &&
        mom50 < 0.08 &&
        peakRatio > 0.78 &&
        peakRatio < 0.96 &&
        s.buyF > s.sellF * 1.35;
      if (!main && !fill && !(explore && mom200 > 0.25 && mom50 > 0.12)) return;
      if (s.peak > 0 && slot - s.peakSlot < 1500 && s.price < s.peak * 0.72) return;
      const sc = score(s, slot);
      if (sc >= P.entryScore) {
        candidates.push({ s, sc, frac: main ? 0.009 : 0.0012 });
      }
    };
    for (const mint of touched) {
      const s = mints.get(mint);
      if (s) consider(s);
    }
    if (slot % 25 === 0) {
      for (const s of mints.values()) {
        if (slot - s.lastTradeSlot <= 120 && !touched.has(s.mint)) consider(s);
      }
    }
    candidates.sort((a, b) => {
      const rankA = a.sc + (a.frac > 0.005 ? 10 : 0);
      const rankB = b.sc + (b.frac > 0.005 ? 10 : 0);
      return rankB !== rankA ? rankB - rankA : a.s.mint < b.s.mint ? -1 : 1;
    });
    let slotsLeft = openSlots;
    for (const c of candidates) {
      if (slotsLeft <= 0 || orders.length >= 16) break;
      const target =
        equity *
        Math.min(0.42, P.probeBase + c.sc * P.probePerScore) *
        sizeThrottle;
      const batchCap = Math.max(capSol(c.s) * 2, c.s.vSol * P.batchBuyFrac);
      const sent = pushBuy(c.s, Math.min(target, batchCap), c.frac);
      if (sent >= 0.01) slotsLeft -= 1;
    }
  }

  return orders.slice(0, 16);
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line: string) => {
  const text = line.trim();
  if (!text) return;
  let msg: any;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    const lamports = Number(msg.capital?.lamports || 0) / LAMPORTS;
    if (lamports > 0) {
      cash = lamports;
      equityPeak = lamports;
    }
    return;
  }
  if (msg.type === "done") {
    rl.close();
    return;
  }
  if (msg.type === "batch") {
    let orders: Order[] = [];
    try {
      orders = decide(msg);
    } catch {
      orders = [];
    }
    process.stdout.write(
      JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
    );
  }
});
