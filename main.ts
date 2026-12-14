// Lantern Sprint — a fresh-launch rider for the pump.fun replay
// (agent-fun/replay/v2).
//
// How this design was reached, because it is the opposite of the first
// drafts. Chasing broad-crowd momentum on older mints lost money on the dev
// window (win rate ~25%, fees ate the rest). An offline pass then seemed to
// find a strongly positive signal — a fresh mint whose real reserves jump
// within its first ~300 slots — but that was an intra-slot illusion: priced
// at the end of the decision slot plus the 2-slot latency, every directional
// signal tested (fresh jump, momentum, dip, breakout, demand windows) was
// slightly negative per unit stake. Fees and adverse selection see to that.
//
// What a sprint ranking actually rewards is therefore not a small steady
// edge but a fat right tail, sized so one runner pays for many stopped
// launches, with drawdown brakes keeping the 50% guardrail intact. The
// order cap is 1% of real reserves PER REPLY, so a meaningful stake is
// built chunk by chunk: enter a fresh launch early, then keep adding one
// capped chunk per batch toward 40% of equity while price holds above
// entry and flow is not sell-led. Exits are a trailing stop only — fixed
// take-profits amputated exactly the runners this sizing exists to catch,
// and removing them was the single biggest dev improvement. Losers are cut
// at -18%, stale positions recycled, one shot per mint ever, and past 30%
// equity drawdown targets halve, past 45% new entries stop.
//
// Protocol: newline JSON on stdin (hello, batch..., done); one reply line
// per batch on stdout echoing its seq, carrying buy/sell orders. Fully
// deterministic: no clocks, no randomness, ties broken by mint address.

import { createInterface } from "node:readline";

const LAMPORTS = 1_000_000_000;

// ---- knobs -----------------------------------------------------------------
const MAX_OPEN = 5;               // harness cap, mirrored so we never overfill
const FRESH_SLOTS = 350;          // entry only this soon after creation
const MIN_ENTRY_AGE = 0;          // and not before this age (slots)
const CROSS_REAL_SOL = 1.0;       // real reserves must jump past this...
const MAX_ENTRY_REAL_SOL = 42;    // ...but a curve already this full is late
const RESERVE_FRACTION = 0.0092;  // stay just under the 1% order cap
const TARGET_EQUITY_SHARE = 0.40; // accumulate toward this share of equity
const MAX_POSITION_SOL = 3.4;     // hard cap on cost in any single mint
const ACCUM_MAX_AGE = 1800;       // stop adding to a mint this old (slots)
const ACCUM_MIN_RATIO = 0.88;     // stop adding if price sags below entry
const ACCUM_MAX_RATIO = 1.9;      // stop adding into a vertical move
const STOP_LOSS = -0.18;          // cut a loser before it becomes the story
const TAKE_PROFIT_1 = 9.9;       // effectively off: trailing exit only (see header)
const TAKE_PROFIT_2 = 19.9;       // ditto — fixed TPs amputated the runners
const TRAIL_ARM = 0.20;           // trailing stop arms once up this much
const TRAIL_GIVEBACK = 0.18;      // exit if price falls this far off its peak
const STALE_SLOTS = 2500;         // ~17 min without progress: recycle capital
const MAX_HOLD_SLOTS = 6500;      // ~43 min hard cap, whatever it is doing
const DRAWDOWN_SOFT = 0.30;       // halve targets past this equity drawdown
const DRAWDOWN_HARD = 0.45;       // stop opening new mints past this drawdown

type MintState = {
  mint: string;
  creator: string;
  createdSlot: number;      // -1 when the mint predates the window
  lastSlot: number;
  price: number;            // lamports per raw token unit
  realSol: number;
  graduated: boolean;
  creatorSold: boolean;
  recentSellSol: number;    // sells seen in the last ~90 slots (flow check)
  recentBuySol: number;
  flow: { slot: number; sol: number; buy: boolean; user: string }[];
};
type PositionMeta = {
  entrySlot: number;
  peakRatio: number;        // best price / average-cost seen while held
  tpStage: number;          // 0 none, 1 first slice banked, 2 second banked
  committedSol: number;     // SOL ordered into this mint so far (fills pending)
  targetSol: number;        // accumulation target for this mint
  lastChunkRealSol: number; // real reserves at our most recent chunk
};

const mints = new Map<string, MintState>();
const heldMeta = new Map<string, PositionMeta>();
const pendingBuy = new Map<string, number>();   // mint -> slot ordered
const pendingSell = new Map<string, number>();
const enteredOnce = new Set<string>();          // one shot per mint, ever
let orderCounter = 0;
let peakEquity = 10 * LAMPORTS;
let cashLamports = 10 * LAMPORTS;
let positions = new Map<string, { tokens: bigint; cost: number }>();

function mintState(mint: string, slot: number): MintState {
  let s = mints.get(mint);
  if (!s) {
    s = {
      mint, creator: "", createdSlot: -1, lastSlot: slot, price: 0,
      realSol: 0, graduated: false, creatorSold: false,
      recentSellSol: 0, recentBuySol: 0, flow: [],
    };
    mints.set(mint, s);
  }
  return s;
}

function notePrice(s: MintState, slot: number, vSol: number, vTok: number, realSol: number) {
  if (vTok <= 0 || vSol <= 0) return;
  s.price = vSol / vTok;
  s.realSol = realSol / LAMPORTS;
  s.lastSlot = slot;
}

// Buy/sell flow over the last `window` slots, for the crowd-leaving exit.
function flow(s: MintState, slot: number, window: number) {
  let buySol = 0, sellSol = 0;
  const buyers = new Set<string>();
  for (let i = s.flow.length - 1; i >= 0; i--) {
    const t = s.flow[i];
    if (t.slot < slot - window) break;
    if (t.buy) { buySol += t.sol; buyers.add(t.user); } else sellSol += t.sol;
  }
  return { buySol, sellSol, buyers: buyers.size };
}

function equityLamports(): number {
  let eq = cashLamports;
  for (const [mint, p] of positions) {
    const s = mints.get(mint);
    eq += s && s.price > 0 ? Number(p.tokens) * s.price : p.cost;
  }
  return eq;
}

type Order =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

function decide(slot: number, touched: Set<string>): Order[] {
  const orders: Order[] = [];
  const equity = equityLamports();
  if (equity > peakEquity) peakEquity = equity;
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  const exiting = new Set<string>();

  // ---- exits first: banking gains and freeing a slot beats any new entry --
  for (const [mint, pos] of [...positions.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const s = mints.get(mint);
    if (!s || s.price <= 0 || pos.tokens <= 0n) continue;
    if (pendingSell.has(mint) && slot - (pendingSell.get(mint) ?? 0) < 12) continue;
    const meta = heldMeta.get(mint)
      ?? { entrySlot: slot, peakRatio: 1, tpStage: 0, committedSol: pos.cost / LAMPORTS, targetSol: 0, lastChunkRealSol: s.realSol };
    heldMeta.set(mint, meta);
    const entryPrice = pos.cost / Number(pos.tokens);
    const ratio = entryPrice > 0 ? s.price / entryPrice : 1;
    if (ratio > meta.peakRatio) meta.peakRatio = ratio;
    const held = slot - meta.entrySlot;
    const f = flow(s, slot, 90);
    const crowdLeaving = f.sellSol > f.buySol * 1.6 && f.sellSol > 0.9;

    let sellFraction = 0;
    if (s.graduated) sellFraction = 1;
    else if (ratio - 1 <= STOP_LOSS) sellFraction = 1;
    else if (meta.peakRatio - 1 >= TRAIL_ARM
      && ratio <= meta.peakRatio * (1 - TRAIL_GIVEBACK)) sellFraction = 1;
    else if (crowdLeaving && ratio < meta.peakRatio * 0.9 && held > 60) sellFraction = 1;
    else if (held >= MAX_HOLD_SLOTS) sellFraction = 1;
    else if (held >= STALE_SLOTS && ratio < 1.05) sellFraction = 1;
    else if (meta.tpStage === 0 && ratio - 1 >= TAKE_PROFIT_1) { sellFraction = 0.4; meta.tpStage = 1; }
    else if (meta.tpStage === 1 && ratio - 1 >= TAKE_PROFIT_2) { sellFraction = 0.4; meta.tpStage = 2; }

    if (sellFraction > 0) {
      const amount = sellFraction >= 1
        ? pos.tokens
        : (pos.tokens * BigInt(Math.round(sellFraction * 100))) / 100n;
      if (amount > 0n) {
        orders.push({
          side: "sell", client_id: `s${++orderCounter}`, mint,
          token_amount: amount.toString(), max_slippage_bps: 1500,
        });
        pendingSell.set(mint, slot);
        exiting.add(mint);
        meta.committedSol *= 1 - sellFraction;
        if (sellFraction >= 1) meta.targetSol = 0;
      }
    }
  }

  // ---- accumulate: the order cap is per reply, so a real stake is built
  // chunk by chunk, one capped buy per batch, while the launch still looks
  // alive. This is where the money is made or lost: a single capped chunk
  // (~1% of real reserves) can never move the needle on 10 SOL, but a
  // position built to a quarter of equity in a mint that then runs to
  // graduation pays for a long string of stopped-out launches. Chunks stop
  // the moment price sags below entry or flow turns sell-led — accumulation
  // into a dying launch is how a sprint bankroll dies.
  for (const [mint, meta] of [...heldMeta.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (orders.length >= 14 || exiting.has(mint)) continue;
    const s = mints.get(mint);
    if (!s || s.graduated || s.price <= 0 || meta.targetSol <= 0) continue;
    if (meta.committedSol >= meta.targetSol) continue;
    if (s.createdSlot < 0 || slot - s.createdSlot > ACCUM_MAX_AGE) continue;
    if (s.creatorSold) continue;
    const pos = positions.get(mint);
    if (pos && pos.tokens > 0n) {
      const entryPrice = pos.cost / Number(pos.tokens);
      const ratio = entryPrice > 0 ? s.price / entryPrice : 1;
      if (ratio < ACCUM_MIN_RATIO || ratio > ACCUM_MAX_RATIO) continue;
    }
    const f = flow(s, slot, 90);
    if (f.sellSol > f.buySol * 0.8 && f.sellSol > 0.8) continue;
    const stakeSol = Math.min(
      s.realSol * RESERVE_FRACTION,
      meta.targetSol - meta.committedSol,
      cashLamports / LAMPORTS * 0.35,
    );
    const lamports = Math.floor(stakeSol * LAMPORTS);
    if (lamports < 12_000_000) continue;
    orders.push({
      side: "buy", client_id: `b${++orderCounter}`, mint,
      quote_lamports: String(lamports), max_slippage_bps: 1200,
    });
    pendingBuy.set(mint, slot);
    meta.committedSol += lamports / LAMPORTS;
    meta.lastChunkRealSol = s.realSol;
  }

  // ---- fresh entries: the launch jump, ranked by how hard it jumped ------
  const openCount = Math.max(positions.size, heldMeta.size - exiting.size);
  let slotsFree = Math.max(0, MAX_OPEN - openCount);
  if (slotsFree === 0 || drawdown >= DRAWDOWN_HARD) return orders.slice(0, 16);

  type Candidate = { s: MintState; score: number; stakeSol: number };
  const candidates: Candidate[] = [];
  for (const mint of touched) {
    const s = mints.get(mint);
    if (!s || s.graduated || s.price <= 0 || s.creatorSold) continue;
    if (enteredOnce.has(mint) || positions.has(mint)) continue;
    if (pendingBuy.has(mint) && slot - (pendingBuy.get(mint) ?? 0) < 12) continue;
    if (s.createdSlot < 0 || slot - s.createdSlot > FRESH_SLOTS || slot - s.createdSlot < MIN_ENTRY_AGE) continue;
    if (s.realSol < CROSS_REAL_SOL || s.realSol > MAX_ENTRY_REAL_SOL) continue;
    // A launch already being sold into is a rug in progress, not a runner.
    const f = flow(s, slot, 120);
    if (f.sellSol > f.buySol * 0.5 && f.sellSol > 0.6) continue;
    // Bigger and faster jump = stronger committed buyer; both rank first.
    const age = Math.max(1, slot - s.createdSlot);
    const score = s.realSol + (FRESH_SLOTS - age) / FRESH_SLOTS * 4;
    const stakeSol = Math.min(s.realSol * RESERVE_FRACTION, cashLamports / LAMPORTS * 0.2);
    if (stakeSol < 0.015) continue;
    candidates.push({ s, score, stakeSol });
  }

  candidates.sort((a, b) => b.score - a.score || (a.s.mint < b.s.mint ? -1 : 1));
  for (const c of candidates) {
    if (slotsFree <= 0 || orders.length >= 14) break;
    const lamports = Math.floor(c.stakeSol * LAMPORTS);
    if (lamports < 15_000_000 || lamports > cashLamports * 0.5) continue;
    orders.push({
      side: "buy", client_id: `b${++orderCounter}`, mint: c.s.mint,
      quote_lamports: String(lamports), max_slippage_bps: 1200,
    });
    pendingBuy.set(c.s.mint, slot);
    enteredOnce.add(c.s.mint);
    // Target scales with equity (compounding) and with how much real SOL
    // the launch already attracted; a deep drawdown halves it.
    const strength = 1;
    let targetSol = Math.min(MAX_POSITION_SOL, equity / LAMPORTS * TARGET_EQUITY_SHARE) * strength;
    if (drawdown >= DRAWDOWN_SOFT) targetSol *= 0.5;
    heldMeta.set(c.s.mint, {
      entrySlot: slot, peakRatio: 1, tpStage: 0,
      committedSol: lamports / LAMPORTS, targetSol, lastChunkRealSol: c.s.realSol,
    });
    slotsFree--;
  }
  return orders.slice(0, 16);
}

function prune(slot: number) {
  // Keep memory flat over tens of thousands of batches: drop stale mints we
  // do not hold (a mint that old will never be a fresh entry again), and
  // trim every kept mint's flow to the judgement window.
  for (const [mint, s] of mints) {
    if (positions.has(mint)) continue;
    if (slot - s.lastSlot > 4000) { mints.delete(mint); continue; }
    while (s.flow.length && s.flow[0].slot < slot - 400) s.flow.shift();
  }
  for (const [mint, t] of pendingBuy) if (slot - t > 30) pendingBuy.delete(mint);
  for (const [mint, t] of pendingSell) if (slot - t > 30) pendingSell.delete(mint);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let batchCount = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg: any;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "hello") {
    // hello carries capital/caps; the knobs above already mirror the caps,
    // and cash is re-read from every batch's account block anyway.
    if (msg.capital?.lamports) {
      cashLamports = Number(msg.capital.lamports);
      peakEquity = cashLamports;
    }
    return;
  }
  if (msg.type === "done") return;
  if (msg.type !== "batch") return;

  const slot: number = msg.slot ?? 0;
  const touched = new Set<string>();

  for (const ev of msg.events ?? []) {
    if (ev.event === "CreateEvent") {
      const s = mintState(ev.mint, slot);
      s.creator = ev.creator ?? ev.user ?? "";
      s.createdSlot = ev.slot ?? slot;
      notePrice(s, slot, Number(ev.virtual_sol_reserves), Number(ev.virtual_token_reserves), 0);
    } else if (ev.event === "TradeEvent") {
      const s = mintState(ev.mint, slot);
      if (!s.creator && ev.creator) s.creator = ev.creator;
      notePrice(s, slot, Number(ev.virtual_sol_reserves),
        Number(ev.virtual_token_reserves), Number(ev.real_sol_reserves));
      s.flow.push({
        slot: ev.slot ?? slot,
        sol: Number(ev.sol_amount) / LAMPORTS,
        buy: !!ev.is_buy,
        user: ev.user ?? "",
      });
      if (!ev.is_buy && s.creator && ev.user === s.creator) s.creatorSold = true;
      touched.add(ev.mint);
    } else if (ev.event === "CompleteEvent") {
      mintState(ev.mint, slot).graduated = true;
      touched.add(ev.mint);
    }
  }
  for (const mark of msg.marks ?? []) {
    const s = mintState(mark.mint, slot);
    notePrice(s, slot, Number(mark.virtual_quote_reserves),
      Number(mark.virtual_token_reserves), Number(mark.real_quote_reserves));
    if (positions.has(mark.mint)) touched.add(mark.mint);
  }
  for (const fill of msg.fills ?? []) {
    if (fill.status !== "filled") {
      // A failed order frees its mint for a fresh decision next batch; a
      // failed first entry also restores its one shot while it is fresh.
      pendingBuy.delete(fill.mint);
      pendingSell.delete(fill.mint);
      if (fill.side === "buy") {
        const meta = heldMeta.get(fill.mint);
        if (meta) meta.committedSol -= Number(fill.quote_lamports ?? 0) / LAMPORTS;
        if (!positions.has(fill.mint) && (!meta || meta.committedSol <= 0.01)) {
          enteredOnce.delete(fill.mint);
          heldMeta.delete(fill.mint);
        }
      }
    }
  }

  cashLamports = Number(msg.account?.cash_lamports ?? cashLamports);
  positions = new Map(
    (msg.account?.positions ?? []).map((p: any) => [
      p.mint,
      { tokens: BigInt(p.token_amount), cost: Number(p.cost_lamports) },
    ]),
  );
  for (const [mint, meta] of [...heldMeta.entries()]) {
    const recentBuy = pendingBuy.has(mint) && slot - (pendingBuy.get(mint) ?? 0) < 12;
    if (!positions.has(mint) && !recentBuy && meta.targetSol <= 0) heldMeta.delete(mint);
    else if (!positions.has(mint) && !recentBuy && slot - meta.entrySlot > 60) heldMeta.delete(mint);
  }

  const orders = decide(slot, touched);
  process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  if (++batchCount % 400 === 0) prune(slot);
});
