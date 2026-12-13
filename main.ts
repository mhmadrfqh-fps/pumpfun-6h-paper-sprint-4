// Sharpest-6h paper trader: a diversified, quality-first momentum bot.
//
// Wire protocol (agent-fun/replay/v2): NDJSON lines on stdin. The harness
// opens with a "hello" (capital, caps, latency, fees), then streams
// "batch" messages. Each batch carries a seq, the current slot, trade /
// create / complete events, price marks, fills for orders sent earlier,
// and the account snapshot. The bot answers each batch with exactly one
// "reply" line echoing the seq and holding at most 16 orders. Orders are
// decided at one slot and execute about two slots later, so every rule
// below is written knowing the fill price will have moved a little.
//
// Design goal, learned from three earlier sprints: a dev window can make
// an aggressive bot look brilliant while rebuilt copies of the same
// window lose money, because the profit came from a handful of coins and
// from pyramiding hard into them. This version therefore trades breadth
// over depth:
//   * entries need a broader buyer base and a deeper reserve than a pure
//     sniper would demand, so a fill is likelier to be repeatable;
//   * position size is capped well below the cash pile and add-on orders
//     are allowed only into positions already in profit, never to average
//     down, and only a few times;
//   * exits are quicker and tighter, banking modest wins and cutting
//     losers before a collapsed reserve turns the sell into dust;
//   * a tight buy slippage cap turns each buy into a soft limit order:
//     if the price ran during the latency, the order is rejected and the
//     mint cools down instead of being chased.
//
// Everything is deterministic: no randomness, no wall clock, and every
// scan that can change an order runs in a sorted or scored order with a
// mint-address tiebreak, so two runs emit byte-identical replies.

const LAMPORTS = 1_000_000_000;

// ---- tunables -------------------------------------------------------------
const CFG = {
  // entry quality gates
  minBuyers: 10, // distinct wallets that have bought
  minTrades: 18,
  minReserveSol: 12, // real SOL reserve; order size scales off this
  minBuyVolSol: 1.8, // decayed recent buy volume (600-slot half-life)
  minBuyShare: 0.7, // buy share of decayed recent volume
  momentumLo: 0.025, // fast/slow EMA gap: confirmed but not parabolic
  momentumHi: 0.25,
  maxRunup: 3.2, // price vs first seen price; later is chasing
  maxOffPeak: 0.05, // price must sit within 5% of its peak (breakout)
  creatorDumpSol: 0.45, // creator selling this much bans the mint
  // sizing: breadth over depth
  orderBpsOfReserve: 90, // harness cap is 100 bps of real reserve
  maxPositionSol: 1.6, // total cost ceiling per mint
  minOrderSol: 0.035, // below this, ~125 bps/side plus tx fee eats the edge
  maxCashShare: 0.16, // one order may use at most 16% of cash
  maxTranches: 8, // first buy plus at most seven add-ons
  addonSpacingSlots: 50,
  addonMinRatio: 0.99, // add only while the position is ~in profit
  // exits, as mark-value / cost ratios
  takeProfit: 1.28,
  stopLoss: 0.88,
  trailArm: 1.09,
  trailKeep: 0.93, // exit after giving back 7% from the peak ratio
  stagnantSlots: 400,
  stagnantRatio: 1.02,
  timeoutSlots: 1100, // ~7 minutes; the final window is only 6 hours
  deadSlots: 550, // no trades at all while holding
  reversalSellShare: 0.55,
  reversalMaxRatio: 1.2,
  reversalMinHold: 100,
  // order handling
  buySlippageBps: 70,
  sellSlippageBps: 300,
  exitCooldownSlots: 900,
  rejectCooldownSlots: 450,
  pendingTimeoutSlots: 400,
  maxOrders: 16,
  maxOpen: 5,
};

// ---- per-mint market state -------------------------------------------------
interface Mint {
  creator: string;
  lastSlot: number;
  firstPrice: number;
  price: number;
  peakPrice: number;
  reserveSol: number;
  trades: number;
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  volSlot: number;
  emaFast: number;
  emaSlow: number;
  creatorBought: number;
  creatorSold: number;
  complete: boolean;
  cooldownUntil: number;
  sellChunk: number; // 1 = sell whole; halves on max_order_size rejects
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  tranches: number;
  lastBuySlot: number;
}

interface Pending {
  mint: string;
  side: string;
  decidedSlot: number;
}

const mints = new Map<string, Mint>();
const heldTrack = new Map<string, Held>();
const pending = new Map<string, Pending>();
const pendingMint = new Map<string, string>();
let orderSeq = 0;
let nowSlot = 0;

function mintState(id: string, slot: number): Mint {
  let m = mints.get(id);
  if (!m) {
    m = {
      creator: "",
      lastSlot: slot,
      firstPrice: 0,
      price: 0,
      peakPrice: 0,
      reserveSol: 0,
      trades: 0,
      buyers: new Set<string>(),
      buyVol: 0,
      sellVol: 0,
      volSlot: slot,
      emaFast: 0,
      emaSlow: 0,
      creatorBought: 0,
      creatorSold: 0,
      complete: false,
      cooldownUntil: -1,
      sellChunk: 1,
    };
    mints.set(id, m);
  }
  return m;
}

function notePrice(m: Mint, virtualSol: number, virtualToken: number): void {
  if (!(virtualSol > 0) || !(virtualToken > 0)) return;
  const px = virtualSol / virtualToken;
  if (m.firstPrice === 0) {
    m.firstPrice = px;
    m.peakPrice = px;
    m.emaFast = px;
    m.emaSlow = px;
  }
  m.price = px;
  if (px > m.peakPrice) m.peakPrice = px;
  m.emaFast += 0.16 * (px - m.emaFast);
  m.emaSlow += 0.035 * (px - m.emaSlow);
}

function decay(m: Mint, slot: number): void {
  const dt = slot - m.volSlot;
  if (dt > 0) {
    const f = Math.pow(0.5, dt / 600);
    m.buyVol *= f;
    m.sellVol *= f;
    m.volSlot = slot;
  }
}

// ---- ingest ----------------------------------------------------------------
function ingestEvent(ev: any, slot: number, touched: Set<string>): void {
  if (!ev || !ev.mint) return;
  const m = mintState(ev.mint, slot);
  if (ev.event === "CreateEvent") {
    m.creator = ev.creator || ev.user || "";
    notePrice(m, Number(ev.virtual_sol_reserves), Number(ev.virtual_token_reserves));
    m.lastSlot = slot;
    return;
  }
  if (ev.event === "CompleteEvent") {
    m.complete = true;
    m.lastSlot = slot;
    touched.add(ev.mint);
    return;
  }
  if (ev.event !== "TradeEvent") return;
  const at = typeof ev.slot === "number" ? ev.slot : slot;
  if (!m.creator && ev.creator) m.creator = ev.creator;
  decay(m, at);
  const sol = Number(ev.sol_amount) / LAMPORTS;
  m.trades += 1;
  m.lastSlot = at;
  if (ev.is_buy) {
    m.buyVol += sol;
    if (m.buyers.size < 400) m.buyers.add(ev.user);
    if (ev.user === m.creator) m.creatorBought += sol;
  } else {
    m.sellVol += sol;
    if (ev.user === m.creator) m.creatorSold += sol;
  }
  notePrice(m, Number(ev.virtual_sol_reserves), Number(ev.virtual_token_reserves));
  m.reserveSol = Number(ev.real_sol_reserves) / LAMPORTS;
  touched.add(ev.mint);
}

function ingestFill(fill: any, slot: number): void {
  const p = pending.get(fill.client_id);
  if (p) {
    pending.delete(fill.client_id);
    if (pendingMint.get(p.mint) === fill.client_id) pendingMint.delete(p.mint);
  }
  const m = mints.get(fill.mint);
  if (fill.status === "filled") {
    if (fill.side === "buy") {
      if (m) m.sellChunk = 1;
      const h = heldTrack.get(fill.mint);
      if (!h) {
        heldTrack.set(fill.mint, {
          entrySlot: slot,
          peakRatio: 1,
          tranches: 1,
          lastBuySlot: slot,
        });
      } else {
        h.tranches += 1;
        h.lastBuySlot = slot;
      }
    } else if (m) {
      // Even a partial (chunked) sell starts the cooldown, so a remainder
      // exit is never immediately re-bought.
      m.cooldownUntil = Math.max(m.cooldownUntil, slot + CFG.exitCooldownSlots);
    }
    return;
  }
  if (!m) return;
  if (fill.side === "sell" && fill.reason === "max_slippage") return; // retry
  if (fill.side === "sell" && fill.reason === "max_order_size") {
    m.sellChunk = Math.max(0.05, m.sellChunk * 0.5); // retry smaller
    return;
  }
  // A rejected buy means the price ran during the latency: cool down
  // rather than reprice and chase it.
  m.cooldownUntil = Math.max(m.cooldownUntil, slot + CFG.rejectCooldownSlots);
}

// ---- decision --------------------------------------------------------------
interface Order {
  side: string;
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

function clientId(side: string): string {
  orderSeq += 1;
  return (side === "buy" ? "b" : "s") + orderSeq.toString(36) + "-" + nowSlot.toString(36);
}

function decide(batch: any): Order[] {
  const slot: number = batch.slot;
  nowSlot = slot;
  const orders: Order[] = [];
  const touched = new Set<string>();

  for (const ev of batch.events || []) ingestEvent(ev, slot, touched);
  for (const mark of batch.marks || []) {
    const m = mintState(mark.mint, slot);
    notePrice(m, Number(mark.virtual_quote_reserves), Number(mark.virtual_token_reserves));
    m.reserveSol = Number(mark.real_quote_reserves) / LAMPORTS;
  }
  for (const fill of batch.fills || []) ingestFill(fill, slot);

  for (const [id, p] of Array.from(pending.entries())) {
    if (slot - p.decidedSlot > CFG.pendingTimeoutSlots) {
      pending.delete(id);
      if (pendingMint.get(p.mint) === id) pendingMint.delete(p.mint);
      const m = mints.get(p.mint);
      if (m) m.cooldownUntil = Math.max(m.cooldownUntil, slot + CFG.rejectCooldownSlots);
    }
  }

  const account = batch.account || { cash_lamports: "0", positions: [] };
  const cash = BigInt(account.cash_lamports || "0");
  const held = new Map<string, any>();
  for (const pos of account.positions || []) held.set(pos.mint, pos);

  // The account snapshot is the source of truth for what we hold.
  for (const id of Array.from(heldTrack.keys())) {
    if (!held.has(id) && !pendingMint.has(id)) heldTrack.delete(id);
  }
  for (const id of held.keys()) {
    if (!heldTrack.has(id)) {
      heldTrack.set(id, { entrySlot: slot, peakRatio: 1, tranches: 1, lastBuySlot: slot });
    }
  }

  // Exits first: freeing a slot and banking cash beats any new entry.
  for (const id of Array.from(held.keys()).sort()) {
    if (orders.length >= CFG.maxOrders) break;
    if (pendingMint.has(id)) continue;
    const pos = held.get(id);
    const track = heldTrack.get(id);
    const m = mints.get(id);
    if (!track || !m || m.price <= 0) continue;
    const tokens = Number(pos.token_amount);
    const cost = Number(pos.cost_lamports);
    if (!(tokens > 0) || !(cost > 0)) continue;
    const value = m.price * tokens;
    const ratio = value / cost;
    if (ratio > track.peakRatio) track.peakRatio = ratio;
    const age = slot - track.entrySlot;
    decay(m, slot);
    const vol = m.buyVol + m.sellVol;
    const sellShare = vol > 0 ? m.sellVol / vol : 0;

    const exit =
      m.complete ||
      ratio >= CFG.takeProfit ||
      ratio <= CFG.stopLoss ||
      (track.peakRatio >= CFG.trailArm && ratio <= track.peakRatio * CFG.trailKeep) ||
      age >= CFG.timeoutSlots ||
      (age >= CFG.stagnantSlots && ratio < CFG.stagnantRatio) ||
      (age >= CFG.deadSlots && slot - m.lastSlot >= CFG.deadSlots) ||
      (age >= CFG.reversalMinHold &&
        sellShare >= CFG.reversalSellShare &&
        ratio < CFG.reversalMaxRatio);
    if (!exit) continue;

    // Sell the whole position in one order. Pre-chunking to the reserve
    // cap is a trap: after a reserve collapse the allowed slice is dust
    // and every dust sell pays a full transaction fee. Chunk only
    // reactively, when the harness itself rejects for size, and abandon
    // a remainder too small to be worth its fee.
    if (m.sellChunk < 0.02) continue;
    let sellTokens = BigInt(pos.token_amount);
    if (m.sellChunk < 1) {
      sellTokens = BigInt(Math.max(1, Math.floor(tokens * m.sellChunk)));
      if (sellTokens > BigInt(pos.token_amount)) sellTokens = BigInt(pos.token_amount);
      const chunkSol = (value * m.sellChunk) / LAMPORTS;
      if (chunkSol < 0.002 && m.sellChunk < 0.5) continue;
    }
    const cid = clientId("sell");
    orders.push({
      side: "sell",
      client_id: cid,
      mint: id,
      token_amount: sellTokens.toString(),
      max_slippage_bps: CFG.sellSlippageBps,
    });
    pending.set(cid, { mint: id, side: "sell", decidedSlot: slot });
    pendingMint.set(id, cid);
  }

  // Entries: score every touched mint that passes all quality gates.
  let openCount = held.size;
  for (const p of pending.values()) if (p.side === "buy") openCount += 1;

  if (orders.length < CFG.maxOrders) {
    interface Cand {
      mint: string;
      score: number;
      lamports: bigint;
      addon: boolean;
    }
    const cands: Cand[] = [];
    for (const id of touched) {
      if (pendingMint.has(id)) continue;
      const m = mints.get(id);
      if (!m || m.complete || m.price <= 0) continue;

      const addon = held.has(id);
      let heldCost = 0;
      if (addon) {
        const track = heldTrack.get(id);
        const pos = held.get(id);
        if (!track || track.tranches >= CFG.maxTranches) continue;
        if (slot - track.lastBuySlot < CFG.addonSpacingSlots) continue;
        heldCost = Number(pos.cost_lamports);
        const ratio = (m.price * Number(pos.token_amount)) / heldCost;
        if (!(ratio >= CFG.addonMinRatio)) continue; // never average down
      } else if (slot < m.cooldownUntil) {
        continue;
      }

      if (m.trades < CFG.minTrades) continue;
      if (m.buyers.size < CFG.minBuyers) continue;
      if (m.reserveSol < CFG.minReserveSol) continue;
      if (m.creatorSold >= CFG.creatorDumpSol) continue;
      if (
        m.creatorBought > 0 &&
        m.creatorSold >= 0.3 * m.creatorBought &&
        m.creatorSold >= 0.15
      ) {
        continue;
      }
      decay(m, slot);
      if (m.buyVol < CFG.minBuyVolSol) continue;
      const vol = m.buyVol + m.sellVol;
      const buyShare = vol > 0 ? m.buyVol / vol : 0;
      if (buyShare < CFG.minBuyShare) continue;
      const momentum = m.emaSlow > 0 ? m.emaFast / m.emaSlow - 1 : 0;
      if (momentum < CFG.momentumLo || momentum > CFG.momentumHi) continue;
      if (m.firstPrice > 0 && m.price / m.firstPrice > CFG.maxRunup) continue;
      if (m.peakPrice > 0 && m.price < m.peakPrice * (1 - CFG.maxOffPeak)) continue;

      const reserveCap =
        (BigInt(Math.floor(m.reserveSol * LAMPORTS)) * BigInt(CFG.orderBpsOfReserve)) /
        10000n;
      const roomCap = BigInt(
        Math.max(0, Math.floor(CFG.maxPositionSol * LAMPORTS) - heldCost),
      );
      const cashCap = (cash * BigInt(Math.floor(CFG.maxCashShare * 10000))) / 10000n;
      let lamports = reserveCap;
      if (lamports > roomCap) lamports = roomCap;
      if (lamports > cashCap) lamports = cashCap;
      if (lamports < BigInt(Math.floor(CFG.minOrderSol * LAMPORTS))) continue;
      if (lamports > cash) continue;

      // Quality score: buy dominance and breadth of the buyer base count
      // most; momentum and reserve depth break ties toward strength.
      const score =
        buyShare * 2.5 +
        Math.min(m.buyers.size, 30) / 20 +
        Math.min(momentum, 0.2) * 2 +
        Math.min(m.reserveSol, 60) / 80;
      cands.push({ mint: id, score, lamports, addon });
    }
    cands.sort(
      (a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0),
    );

    let cashLeft = cash;
    for (const c of cands) {
      if (!c.addon && openCount >= CFG.maxOpen) continue;
      if (orders.length >= CFG.maxOrders) break;
      if (c.lamports > cashLeft) continue;
      const cid = clientId("buy");
      orders.push({
        side: "buy",
        client_id: cid,
        mint: c.mint,
        quote_lamports: c.lamports.toString(),
        max_slippage_bps: CFG.buySlippageBps,
      });
      pending.set(cid, { mint: c.mint, side: "buy", decidedSlot: slot });
      pendingMint.set(c.mint, cid);
      cashLeft -= c.lamports;
      if (!c.addon) openCount += 1;
    }
  }

  return orders;
}

// ---- NDJSON main loop -------------------------------------------------------
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let cut = buffer.indexOf("\n");
  while (cut >= 0) {
    const line = buffer.slice(0, cut).trim();
    buffer = buffer.slice(cut + 1);
    cut = buffer.indexOf("\n");
    if (!line) continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === "hello") {
      if (msg.caps && typeof msg.caps.max_open_positions === "number") {
        CFG.maxOpen = Math.min(CFG.maxOpen, msg.caps.max_open_positions);
      }
      if (msg.caps && typeof msg.caps.max_orders_per_batch === "number") {
        CFG.maxOrders = Math.min(CFG.maxOrders, msg.caps.max_orders_per_batch);
      }
    } else if (msg.type === "batch") {
      const orders = decide(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    }
    // "done" needs no reply.
  }
});
