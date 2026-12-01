// Thrust-and-Pace — cbBTC 1-minute scalp-race bot (agent-fun/bars-replay/v1).
//
// Two engines share one long-only position, tracked as lots:
//
// 1) Thrust core (the profit engine). When the 30-bar return reaches
//    +38 bps AND the 30-bar Kaufman efficiency ratio (net move over
//    total path) is at least 0.42 — the move travelled in a straight
//    line rather than chopping — the bot buys a $400 core lot and
//    rides it with a 90 bp trailing stop under the highest close
//    since entry (a -220 bp disaster stop is the only other exit).
//    The efficiency gate is what keeps thrust entries out of chop,
//    where the ungated core bled most in testing. On a pullback of
//    60 bps or more below that peak, with the 30-bar return still
//    positive and the latest bar ticking up, it adds a $200 lot (at
//    most two adds). A 15-bar cooldown follows every core exit.
//    Momentum thrusts are the one entry family that stayed
//    profitable on every 24-hour Orca window tested; EMA-cross and
//    breakout-chase entries lost.
//
// 2) Pace lots (the trade-count engine). The race only pays entries
//    with 20+ trades in 240 bars, so $102 lots buy 15-bar dips
//    (return <= -30 bps with an uptick) and exit at +55 bps, -40 bps,
//    or after 60 bars. Up to four lots overlap, spaced 6 bars apart,
//    against a pace target of 24 trades; a cash reserve keeps the
//    core from starving them. Entry discipline follows a deficit
//    ladder instead of a cliff: while the bot is on pace only true
//    -30 bp dips fire; each trade of deficit beyond the first
//    relaxes the dip threshold by 12 bps, and only a deficit of
//    four or more buys unconditionally. That keeps forced buys —
//    the main fee bleed in chop — rare and late, while the ladder
//    still guarantees the 20-trade bar. Overlapping lots are what
//    lets the exits stay wide enough to beat the ~15 bp round-trip
//    cost while the fills still arrive fast enough to clear the bar.
//
// Drawdown tiers guard the 25% race limit from far away: at 5%
// drawdown core buys halve and pace lots cap at one; at 9% core
// entries stop and the trail tightens to 70 bps; at 13% everything
// is sold and only pace lots trade, until 20 trades are banked.
//
// Every decision is a pure function of bars, fills and the account
// snapshot already received: no clock, no network, no randomness, no
// files. Money and quantities are BigInt quote units; indicator
// math is plain double arithmetic in a fixed order, so two runs on
// the same data emit byte-identical replies. At most one order is
// sent per bar (exits before entries), every buy is $102 or more,
// and every partial sell is sized to at least $101 at the latest
// close (or empties the position), as the harness requires.

const SYMBOL = "CBBTC";
const SLIP_BPS = 120;

const CORE_USD = 400_000_000n;
const CORE_ADD_USD = 200_000_000n;
const CORE_MAX_ADDS = 2;
const MOM_R30_BPS = 38;
const CORE_TRAIL_BPS = 90;
const CORE_TRAIL_TIGHT_BPS = 70;
const CORE_DISASTER_BPS = 220;
const CORE_COOLDOWN = 15;
const CORE_ADD_DIP_BPS = 60;
const CORE_ADD_SPACING = 12;

const PACER_USD = 102_000_000n;
const PACER_MAX_LOTS = 4;
const PACER_SPACING = 6;
const PACER_TP_BPS = 55;
const PACER_SL_BPS = 40;
const PACER_SL_TIER3_BPS = 20;
const PACER_HOLD = 60;
const PACER_TARGET_CAP = 24;
const PACER_DIP_R15_BPS = -30;
const PACER_LADDER_RELAX_BPS = 12;
const CORE_ER_MIN = 0.42;
const ER_WINDOW = 30;

const MIN_SELL_USD = 101_000_000n;
const RESERVE_HIGH = 230_000_000n;
const RESERVE_LOW = 115_000_000n;

interface BarMsg { symbol: string; t: number; o: string; h: string; l: string; c: string; o_depth: string[]; c_depth: string[] }
interface FillMsg { client_id: string; symbol: string; side: string; status: string; price: string; qty: string }
interface PosMsg { symbol: string; qty: string; cost_quote_units: string }
interface AccountMsg { cash_quote_units: string; positions: PosMsg[]; equity_quote_units: string }
interface HelloMsg {
  type: string;
  warmup_bars?: number;
  symbols?: { symbol: string; price_scale: number; qty_scale: number }[];
  capital?: { quote_scale: number };
  fees?: { min_notional_quote_units: string };
}
interface BatchMsg { type: string; seq: number; bars?: BarMsg[]; fills?: FillMsg[]; account?: AccountMsg }

interface Lot { kind: string; qty: bigint; px: number; bar: number }

let priceScale = 5;
let qtyScale = 8;
let quoteScale = 6;
let warmupBars = 0;

const closes: number[] = [];
const lots: Lot[] = [];
let barsSeen = 0;
let ema9 = 0;
let emaReady = false;
let cashQ = 0n;
let equityQ = 0n;
let acctQty = 0n;
let trades = 0;
let peakEquity = 1000;
let flattened = false;
let corePeak = 0;
let coreFirstBar = -1;
let coreAdds = 0;
let lastCoreBuy = -999;
let coreCoolUntil = -1;
let lastPacerBuy = -999;

function totalQty(): bigint {
  let q = 0n;
  for (const l of lots) q += l.qty;
  return q;
}

function kindQty(kind: string): bigint {
  let q = 0n;
  for (const l of lots) if (l.kind === kind) q += l.qty;
  return q;
}

function kindLots(kind: string): Lot[] {
  return lots.filter((l) => l.kind === kind);
}

function consume(kind: string, need0: bigint): void {
  let need = need0;
  const order = [kind, "pacer", "core"].filter((v, i, a) => a.indexOf(v) === i);
  for (const kk of order) {
    for (const l of lots) {
      if (need <= 0n) break;
      if (l.kind !== kk) continue;
      const take = l.qty < need ? l.qty : need;
      l.qty -= take;
      need -= take;
    }
    for (let i = lots.length - 1; i >= 0; i--) {
      if (lots[i].qty <= 0n) lots.splice(i, 1);
    }
    if (need <= 0n) break;
  }
}

function valueQuote(qty: bigint, priceRaw: bigint): bigint {
  const num = qty * priceRaw * 10n ** BigInt(quoteScale);
  const den = 10n ** BigInt(qtyScale + priceScale);
  return num / den;
}

function qtyForQuote(usdQ: bigint, priceRaw: bigint): bigint {
  if (priceRaw <= 0n) return 0n;
  const num = usdQ * 10n ** BigInt(qtyScale + priceScale);
  const den = priceRaw * 10n ** BigInt(quoteScale);
  return num / den;
}

function sellQtyFor(kind: string, closeRaw: bigint, wantQty: bigint | null): bigint {
  const want = wantQty === null ? kindQty(kind) : wantQty;
  const tot = totalQty();
  if (want <= 0n || tot <= 0n) return 0n;
  if (want >= tot) return tot;
  const val = valueQuote(want, closeRaw);
  if (val >= MIN_SELL_USD) return want;
  const extra = qtyForQuote(MIN_SELL_USD - val, closeRaw) + 1n;
  const q = want + extra;
  return q > tot ? tot : q;
}

function retBps(back: number): number {
  const n = closes.length;
  if (n <= back) return 0;
  return (closes[n - 1] / closes[n - 1 - back] - 1) * 10000;
}

function efficiencyRatio(window: number): number {
  const n = closes.length;
  if (n <= window) return 1;
  const net = Math.abs(closes[n - 1] - closes[n - 1 - window]);
  let path = 0;
  for (let i = n - window; i < n; i++) path += Math.abs(closes[i] - closes[i - 1]);
  return path > 0 ? net / path : 0;
}

function room(usdQ: bigint, posValQ: bigint): boolean {
  return cashQ >= usdQ && posValQ + usdQ <= (equityQ * 99n) / 100n;
}

type Order = { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

function decide(seq: number, closeRaw: bigint): Order[] {
  const k = barsSeen - 1 - warmupBars;
  const close = closes[closes.length - 1];
  const equityUsd = Number(equityQ) / 1e6;
  if (equityUsd > peakEquity) peakEquity = equityUsd;
  const dd = peakEquity > 0 ? (peakEquity - equityUsd) / peakEquity : 0;
  if (closes.length < 32 || k < 0) return [];
  const r15 = retBps(15);
  const r30 = retBps(30);
  const er30 = efficiencyRatio(ER_WINDOW);
  const uptick = close > closes[closes.length - 2];
  const posValQ = valueQuote(totalQty(), closeRaw);
  const tier = dd >= 0.13 ? 3 : dd >= 0.09 ? 2 : dd >= 0.05 ? 1 : 0;

  if (tier === 3 && totalQty() > 0n && !flattened) {
    flattened = true;
    const tag = kindQty("core") > 0n ? "sc" : "sp";
    return [{ side: "sell", client_id: tag + seq, symbol: SYMBOL, qty: totalQty().toString(), max_slippage_bps: SLIP_BPS }];
  }

  const cq = kindQty("core");
  if (cq > 0n) {
    if (close > corePeak) corePeak = close;
    const first = kindLots("core")[0];
    const ret = (close / first.px - 1) * 10000;
    const trail = tier >= 2 ? CORE_TRAIL_TIGHT_BPS : CORE_TRAIL_BPS;
    const trailHit = corePeak > 0 && ((corePeak - close) / corePeak) * 10000 >= trail;
    if (trailHit || ret <= -CORE_DISASTER_BPS) {
      const q = sellQtyFor("core", closeRaw, null);
      if (q > 0n) return [{ side: "sell", client_id: "sc" + seq, symbol: SYMBOL, qty: q.toString(), max_slippage_bps: SLIP_BPS }];
    }
  }

  const plats = kindLots("pacer");
  for (const pl of plats) {
    const ret = (close / pl.px - 1) * 10000;
    const held = k - pl.bar;
    const sl = tier === 3 ? PACER_SL_TIER3_BPS : PACER_SL_BPS;
    if (held >= 3 && (ret >= PACER_TP_BPS || ret <= -sl || held >= PACER_HOLD)) {
      const q = sellQtyFor("pacer", closeRaw, pl.qty);
      if (q > 0n) return [{ side: "sell", client_id: "sp" + seq, symbol: SYMBOL, qty: q.toString(), max_slippage_bps: SLIP_BPS }];
      break;
    }
  }

  const scored = k + 1;
  const target0 = Math.min(PACER_TARGET_CAP, Math.max(0, Math.floor((scored - 15) / 5)));
  const reserve = target0 - trades > 1 ? RESERVE_HIGH : RESERVE_LOW;

  if (tier <= 1) {
    const coreUsd = tier === 0 ? CORE_USD : CORE_USD / 2n;
    if (cq <= 0n && k >= coreCoolUntil) {
      if (r30 >= MOM_R30_BPS && er30 >= CORE_ER_MIN && room(coreUsd, posValQ) && cashQ >= coreUsd + reserve) {
        return [{ side: "buy", client_id: "c" + seq, symbol: SYMBOL, notional_quote_units: coreUsd.toString(), max_slippage_bps: SLIP_BPS }];
      }
    } else if (cq > 0n && coreAdds < CORE_MAX_ADDS && k - lastCoreBuy >= CORE_ADD_SPACING) {
      const dipAdd = corePeak > 0
        && ((corePeak - close) / corePeak) * 10000 >= CORE_ADD_DIP_BPS
        && r30 > 0 && uptick;
      if (dipAdd && room(CORE_ADD_USD, posValQ) && cashQ >= CORE_ADD_USD + reserve) {
        return [{ side: "buy", client_id: "a" + seq, symbol: SYMBOL, notional_quote_units: CORE_ADD_USD.toString(), max_slippage_bps: SLIP_BPS }];
      }
    }
  }

  const target = target0;
  const deficit = target - trades;
  const maxLots = tier >= 1 ? 1 : PACER_MAX_LOTS;
  if (deficit > 0 && plats.length < maxLots && k - lastPacerBuy >= PACER_SPACING && room(PACER_USD, posValQ)) {
    if (!(tier === 3 && trades >= 20)) {
      const ladderDip = deficit >= 2
        ? PACER_DIP_R15_BPS + PACER_LADDER_RELAX_BPS * (deficit - 1)
        : PACER_DIP_R15_BPS;
      const fire = (r15 <= ladderDip && uptick) || deficit >= 4;
      if (fire) {
        return [{ side: "buy", client_id: "p" + seq, symbol: SYMBOL, notional_quote_units: PACER_USD.toString(), max_slippage_bps: SLIP_BPS }];
      }
    }
  }
  return [];
}

function onBatch(msg: BatchMsg): void {
  const seq = msg.seq;
  const bar = (msg.bars ?? []).filter((b) => b.symbol === SYMBOL).at(-1);
  const k = barsSeen - warmupBars;
  for (const f of msg.fills ?? []) {
    if (f.status !== "filled") continue;
    if (f.client_id.startsWith("_")) continue;
    trades += 1;
    const px = Number(BigInt(f.price)) / 10 ** priceScale;
    const q = BigInt(f.qty);
    if (f.side === "buy") {
      const kind = f.client_id.startsWith("p") ? "pacer" : "core";
      lots.push({ kind, qty: q, px, bar: k });
      if (kind === "core") {
        if (coreFirstBar < 0) {
          coreFirstBar = k;
          corePeak = px;
          coreAdds = 0;
        } else {
          coreAdds += 1;
        }
        lastCoreBuy = k;
      } else {
        lastPacerBuy = k;
      }
    } else {
      const kind = f.client_id.startsWith("sp") ? "pacer" : "core";
      consume(kind, q);
      if (kind === "core" && kindQty("core") <= 0n) {
        coreFirstBar = -1;
        corePeak = 0;
        coreCoolUntil = k + CORE_COOLDOWN;
      }
    }
  }
  if (msg.account) {
    cashQ = BigInt(msg.account.cash_quote_units);
    equityQ = BigInt(msg.account.equity_quote_units);
    const pos = msg.account.positions.find((p) => p.symbol === SYMBOL);
    acctQty = pos ? BigInt(pos.qty) : 0n;
    if (acctQty <= 0n && totalQty() > 0n) {
      lots.length = 0;
      coreFirstBar = -1;
      corePeak = 0;
    }
  }
  let orders: Order[] = [];
  if (bar) {
    const closeRaw = BigInt(bar.c);
    const close = Number(closeRaw) / 10 ** priceScale;
    closes.push(close);
    barsSeen += 1;
    if (!emaReady) {
      ema9 = close;
      emaReady = true;
    } else {
      ema9 += 0.2 * (close - ema9);
    }
    orders = decide(seq, closeRaw);
  }
  process.stdout.write(JSON.stringify({ type: "reply", seq, orders }) + "\n");
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf("\n");
    if (line.length === 0) continue;
    const msg = JSON.parse(line) as { type: string };
    if (msg.type === "hello") {
      const h = msg as unknown as HelloMsg;
      warmupBars = h.warmup_bars ?? 0;
      const sym = (h.symbols ?? []).find((s) => s.symbol === SYMBOL);
      if (sym) {
        priceScale = sym.price_scale;
        qtyScale = sym.qty_scale;
      }
      if (h.capital) quoteScale = h.capital.quote_scale;
      continue;
    }
    if (msg.type === "done") {
      process.exit(0);
    }
    if (msg.type === "batch") {
      onBatch(msg as unknown as BatchMsg);
    }
  }
});
