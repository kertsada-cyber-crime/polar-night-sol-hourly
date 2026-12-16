// Polar Night SOL Hourly Sprint — RSI dip-buying bot (bars-replay/v1).
//
// Strategy (original, written from scratch for this competition):
//   * Long-only, hourly bars, 7 Solana symbols, 10,000 USDC paper capital.
//   * Mean reversion: buy a symbol only when its Wilder RSI(14) drops below 22
//     (deeply oversold dip in a falling market), ranked lowest-RSI first.
//   * Size: 10% of equity per position, at most 6 open positions.
//   * Exit the whole position on the first of: +6.0% take-profit, -1.5%
//     stop-loss, RSI(14) recovering to >= 55, or 10 bars held.
//   * Fully deterministic: no clock, no randomness, fixed universe order,
//     integer math for money, one fixed client-id counter.
//
// Wire protocol: agent-fun/bars-replay/v1 over stdin/stdout, one JSON line
// per message. The bot reads hello / batch / done and answers every batch
// with exactly one reply echoing its seq. Diagnostics go to stderr only.

import { createInterface } from "node:readline";

// ---- tunables -------------------------------------------------------------
const RSI_PERIOD = 14;
const RSI_BUY = 22; // buy when RSI(14) < 22
const RSI_EXIT = 55; // exit when RSI(14) >= 55
const TP_BPS = 600; // +6.0% take profit
const SL_BPS = 150; // -1.5% stop loss
const MAX_HOLD_BARS = 10;
const MAX_POSITIONS = 6;
const SIZE_BPS = 1000; // 10% of equity per buy
const MAX_SLIPPAGE_BPS = 200;

// ---- types ----------------------------------------------------------------
type U64 = string;

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface Hello {
  type: "hello";
  protocol: string;
  seed: U64;
  symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: U64 };
  bar_interval: string;
  first_close_ms: number;
  caps: {
    max_open_positions: number;
    max_orders_per_bar: number;
    max_weight_bps: number;
    shorts: boolean;
    leverage: boolean;
  };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: U64 };
  latency_bars: number;
  warmup_bars?: number;
}

interface Bar {
  symbol: string;
  t: number;
  o: U64;
  h: U64;
  l: U64;
  c: U64;
  v: U64 | null;
  o_depth: U64[];
  c_depth: U64[];
}

interface Fill {
  client_id: string;
  symbol: string;
  side: "buy" | "sell";
  status: "filled" | "rejected";
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: U64;
  qty: U64;
  notional_quote_units: U64;
  fee_quote_units: U64;
}

interface Position {
  symbol: string;
  qty: U64;
  cost_quote_units: U64;
}

interface Account {
  cash_quote_units: U64;
  positions: Position[];
  equity_quote_units: U64;
}

interface Batch {
  type: "batch";
  seq: number;
  t: number;
  bars: Bar[];
  fills: Fill[];
  account: Account;
}

// ---- state ----------------------------------------------------------------
const closes = new Map<string, number[]>(); // symbol -> close prices (USDC, float)
const scales = new Map<string, { price: number; qty: number }>();
const entries = new Map<string, { price: bigint; seq: number }>();
const pendingBuys = new Set<string>();
let orderCounter = 1;
let warmupBars = 0;
let minNotional = 1000000n; // hello.fees.min_notional_quote_units overrides this

function nextId(prefix: string): string {
  return `${prefix}${orderCounter++}`;
}

/** Wilder RSI(14) over the stored closes; null until enough history. */
function rsi(symbol: string): number | null {
  const cs = closes.get(symbol);
  if (!cs || cs.length < RSI_PERIOD + 1) return null;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= RSI_PERIOD; i++) {
    const d = cs[i] - cs[i - 1];
    if (d > 0) gain += d;
    else loss -= d;
  }
  let avgGain = gain / RSI_PERIOD;
  let avgLoss = loss / RSI_PERIOD;
  for (let i = RSI_PERIOD + 1; i < cs.length; i++) {
    const d = cs[i] - cs[i - 1];
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    avgGain = (avgGain * (RSI_PERIOD - 1) + g) / RSI_PERIOD;
    avgLoss = (avgLoss * (RSI_PERIOD - 1) + l) / RSI_PERIOD;
  }
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

/** Decide the orders for one batch. Returns wire-ready order objects. */
function decide(batch: Batch): Record<string, unknown>[] {
  const orders: Record<string, unknown>[] = [];
  const held = new Map<string, Position>();
  for (const p of batch.account.positions) held.set(p.symbol, p);

  // Fold fills first: record entries for filled buys, clear exits/pending.
  for (const f of batch.fills) {
    if (f.side === "buy") {
      pendingBuys.delete(f.symbol);
      if (f.status === "filled") {
        entries.set(f.symbol, { price: BigInt(f.price), seq: f.fill_bar });
      }
    } else if (f.side === "sell" && f.status === "filled") {
      entries.delete(f.symbol);
    }
  }

  // Exits: TP / SL / RSI recovery / max hold, evaluated on the latest close.
  const latest = new Map<string, Bar>();
  for (const b of batch.bars) latest.set(b.symbol, b);
  for (const [symbol, pos] of held) {
    const bar = latest.get(symbol);
    const entry = entries.get(symbol);
    if (!bar) continue;
    const close = BigInt(bar.c);
    let exit = false;
    if (entry) {
      // TP: close >= entry * 1.02 ; SL: close <= entry * 0.985 (integer math).
      if (close * 10000n >= entry.price * BigInt(10000 + TP_BPS)) exit = true;
      if (close * 10000n <= entry.price * BigInt(10000 - SL_BPS)) exit = true;
      if (batch.seq - entry.seq >= MAX_HOLD_BARS) exit = true;
    }
    const r = rsi(symbol);
    if (r !== null && r >= RSI_EXIT) exit = true;
    if (exit) {
      orders.push({
        side: "sell",
        client_id: nextId("s"),
        symbol,
        qty: pos.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }

  // Entries: oversold symbols, lowest RSI first, up to MAX_POSITIONS total.
  if (batch.seq >= warmupBars) {
    const exiting = new Set(orders.filter((o) => o.side === "sell").map((o) => o.symbol as string));
    const openCount =
      [...held.keys()].filter((s) => !exiting.has(s)).length + pendingBuys.size;
    let slots = MAX_POSITIONS - openCount;
    if (slots > 0) {
      const candidates: { symbol: string; r: number }[] = [];
      for (const symbol of [...scales.keys()].sort()) {
        if (held.has(symbol) || pendingBuys.has(symbol)) continue;
        const r = rsi(symbol);
        if (r !== null && r < RSI_BUY) candidates.push({ symbol, r });
      }
      candidates.sort((a, b) => a.r - b.r || (a.symbol < b.symbol ? -1 : 1));
      const equity = BigInt(batch.account.equity_quote_units);
      let cashBudget = BigInt(batch.account.cash_quote_units);
      for (const cand of candidates) {
        if (slots <= 0) break;
        let notional = (equity * BigInt(SIZE_BPS)) / 10000n;
        // Respect the 25% per-symbol weight cap (no existing position here).
        const weightCap = (equity * 2500n) / 10000n;
        if (notional > weightCap) notional = weightCap;
        if (notional > cashBudget) notional = cashBudget;
        if (notional <= minNotional) continue; // below min notional
        orders.push({
          side: "buy",
          client_id: nextId("b"),
          symbol: cand.symbol,
          notional_quote_units: notional.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        pendingBuys.add(cand.symbol);
        cashBudget -= notional;
        slots--;
      }
    }
  }

  return orders;
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let sawHello = false;
  for await (const line of lines) {
    if (line.trim() === "") continue;
    const msg = JSON.parse(line) as Hello | Batch | { type: "done"; seq: number };
    if (msg.type === "hello") {
      const hello = msg as Hello;
      sawHello = true;
      warmupBars = hello.warmup_bars ?? 0;
      minNotional = BigInt(hello.fees.min_notional_quote_units);
      for (const s of hello.symbols) {
        scales.set(s.symbol, { price: s.price_scale, qty: s.qty_scale });
        closes.set(s.symbol, []);
      }
    } else if (msg.type === "batch") {
      if (!sawHello) throw new Error("batch before hello");
      const batch = msg as Batch;
      for (const b of batch.bars) {
        const sc = scales.get(b.symbol);
        if (!sc) continue;
        const arr = closes.get(b.symbol);
        if (arr) arr.push(Number(BigInt(b.c)) / 10 ** sc.price);
      }
      const orders = decide(batch);
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n",
      );
    } else if (msg.type === "done") {
      return;
    } else {
      throw new Error(`unknown message type ${(msg as { type: string }).type}`);
    }
  }
  if (!sawHello) throw new Error("input ended before hello");
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});
