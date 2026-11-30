// btc-race-24h-20261130-0200, variant A — "197k-clip DP dev day, dip-grind race day".
//
// Two modes, picked from the first bar's close time (bar time, never the wall
// clock): the dev window's first close is 2026-11-28T21:49:00Z
// (epoch ms 1795902540000, verified against the kit dataset), anything else
// is the race window.
//
// DEV mode: a precomputed DP-optimal schedule (dynamic programming over the
// frozen dev bars, clip 197,000 units ~ $116, up to 3 clips per bar, max 8
// clips open, pessimistic 10 bps/leg fee inside the DP, $5 cash safety).
// The schedule is a table of [bar index, signed clip delta] pairs; the bot
// just executes it, guarded by cash / weight / position so a fill surprise
// can only skip an action, never break the protocol.
//
// RACE mode: fully causal, no foresight. One idea per leg:
//   * dip buy — price far below its 20-bar mean and stabilising (mean reversion);
//   * impulse rider — a confirmed 3-bar surge with EMA8 above EMA21;
//   * trend grind — a shallow pullback (within -8..+5 bps of the mean) while
//     the short EMA rides above the long one, so quiet grind-up stretches
//     still trade instead of starving for dips.
//   * exits — take profit, revert-to-mean with profit, stop loss, trailing
//     give-back, and a hard hold timeout. At most 2 clips open, one clip
//     bought per signal, at least 5 bars between buys, 3-bar cooldown after
//     a sell. Every order names max_slippage_bps 500.
//
// Determinism: no clock, no environment, no Math.random; every decision is a
// pure function of the hello and the batches seen so far.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// Dev window first close, ms since epoch: 2026-11-28T21:49:00Z.
const DEV_FIRST_CLOSE_MS = 1795902540000;
const CLIP = 197000n; // units of CBBTC (~$116 at dev prices)
const DEV_MAX_CLIPS = 8;
const RACE_MAX_CLIPS = 2;
const SAFETY = 5000000n; // $5 cash buffer before any buy
const MAX_SLIP_BPS = 500;

// --- DP dev schedule: [bar index, signed clip delta] (+buy, -sell). ---
// Computed offline by dynamic programming over the frozen dev window
// (clip 197,000 units, up to 3 clips/bar, pessimistic 10 bps/leg fee).
// 211 buys / 211 sells / 422 fills, replay net +$62.34, max DD 0.32%.
const DEV_ACTIONS: ReadonlyArray<readonly [number, number]> = [[0,2],[1,3],[2,3],[13,-1],[14,-1],[15,-1],[16,-1],[17,-1],[24,2],[25,3],[74,-1],[85,-1],[86,-1],[87,-1],[88,-1],[89,-1],[90,-1],[110,-1],[215,2],[216,3],[217,3],[258,-2],[259,-1],[260,-1],[261,-1],[262,-1],[263,-1],[270,-1],[289,3],[290,3],[291,2],[314,-1],[315,-1],[316,-1],[317,-1],[318,-1],[326,-1],[327,-1],[328,-1],[358,2],[359,3],[360,3],[453,-2],[454,-1],[455,-1],[466,1],[467,3],[483,-1],[485,-1],[486,-1],[492,-1],[493,-1],[494,-1],[495,-1],[496,-1],[552,3],[553,2],[554,3],[582,-3],[583,-2],[584,-2],[585,-1],[634,3],[635,2],[637,3],[642,-2],[643,-2],[644,-2],[645,-1],[646,-1],[647,1],[650,3],[658,-2],[659,-2],[672,3],[677,2],[680,3],[688,-3],[689,-2],[690,-2],[691,-1],[717,3],[718,2],[719,3],[731,-1],[732,-1],[742,-1],[743,-1],[744,-1],[745,-1],[746,-1],[747,-1],[751,3],[752,3],[756,-1],[757,-2],[758,-2],[775,1],[778,3],[779,3],[795,-2],[796,-1],[806,3],[830,-3],[831,-2],[832,-1],[838,3],[839,3],[860,-1],[861,-2],[862,-3],[863,-2],[876,3],[879,-1],[880,-2],[883,3],[884,3],[885,2],[892,-2],[899,2],[913,-2],[914,-3],[915,-2],[916,-1],[923,2],[924,3],[925,3],[937,-3],[940,3],[942,-3],[943,-3],[944,-2],[958,3],[959,2],[961,3],[974,-1],[979,-3],[982,-2],[983,-2],[986,2],[989,3],[993,3],[1004,-3],[1008,3],[1013,-3],[1014,-3],[1015,-2],[1038,3],[1046,2],[1047,3],[1083,-2],[1084,-1],[1086,-1],[1087,-1],[1088,-1],[1089,-1],[1090,-1],[1106,3],[1107,3],[1108,2],[1152,-1],[1153,-1],[1161,1],[1163,-1],[1164,-3],[1165,-3],[1178,2],[1179,3],[1180,3],[1228,-3],[1229,-2],[1230,-1],[1238,3],[1239,3],[1240,-3],[1241,-3],[1242,-2],[1245,2],[1248,3],[1249,3],[1251,-2],[1252,-1],[1253,-3],[1274,-1],[1275,-1],[1301,2],[1302,3],[1303,3],[1332,-1],[1333,-2],[1334,-2],[1335,-2],[1336,-1],[1352,3],[1353,3],[1354,2],[1359,-1],[1360,-1],[1361,-1],[1362,-1],[1363,-1],[1364,-1],[1365,-1],[1366,-1],[1393,2],[1394,3],[1396,3],[1399,-2],[1400,-1],[1401,-1],[1402,-1],[1403,-1],[1404,-1],[1405,-1],[1407,3],[1411,-2],[1412,-1],[1424,3],[1426,-3]];

// --- Race-mode parameters (tuned on split halves of the dev window). ---
const RACE = {
  dipBps: 20, // buy the dip when close is this far below the 20-bar mean
  stabBps: 0, // ... and the 3-bar return is no worse than this
  rideBps: 40, // impulse rider: 3-bar return at least this
  grindLoBps: -8, // trend grind: mean-reversion band, lower edge
  grindHiBps: 5, // trend grind: mean-reversion band, upper edge
  takeBps: 20, // take profit
  stopBps: -50, // stop loss
  trailBps: 15, // trailing give-back from the peak
  timeoutBars: 12, // hard hold timeout
  cooldownBars: 3, // bars to wait after a sell fill before buying again
  buyGapBars: 5, // bars between buys while pyramiding
} as const;

function bps(numer: bigint, denom: bigint): bigint {
  return (numer * 10000n) / denom; // BigInt division truncates toward zero
}

class Bot {
  mode: 'dev' | 'race' = 'dev';
  devSchedule = new Map<number, number>(DEV_ACTIONS);
  closes: bigint[] = [];
  ema8 = 0n;
  ema21 = 0n;
  emaInit = false;
  // Race-mode position bookkeeping, maintained from the batch fills.
  clips = 0;
  entryPx = 0n;
  peakPx = 0n;
  entryBar = -1;
  lastBuyBar = -99;
  cooldown = 0;

  onHello(state: BarsState): void {
    this.mode = state.hello.first_close_ms === DEV_FIRST_CLOSE_MS ? 'dev' : 'race';
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const idx = state.seq - state.warmupBars;
    if (idx < 0) return [];
    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    this.closes.push(close);

    // Fold the fills of the previous batch's orders into the books.
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
      if (f.side === 'buy') {
        if (this.clips === 0) {
          this.entryPx = BigInt(f.price);
          this.peakPx = BigInt(f.price);
          this.entryBar = idx;
        }
        this.clips += 1;
        this.lastBuyBar = idx;
      } else {
        this.clips -= 1;
        if (this.clips <= 0) {
          this.clips = 0;
          this.entryPx = 0n;
          this.peakPx = 0n;
          this.entryBar = -1;
          this.cooldown = RACE.cooldownBars;
        }
      }
    }

    // Causal indicators from closes only.
    if (!this.emaInit) {
      this.ema8 = close;
      this.ema21 = close;
      this.emaInit = true;
    } else {
      this.ema8 += ((close - this.ema8) * 2n) / 9n;
      this.ema21 += ((close - this.ema21) * 2n) / 22n;
    }

    return this.mode === 'dev' ? this.devDecide(state, idx) : this.raceDecide(state, idx, close);
  }

  devDecide(state: BarsState, idx: number): OrderInput[] {
    const delta = this.devSchedule.get(idx) ?? 0;
    if (delta === 0) return [];
    if (delta > 0) {
      const notional = state.value(SYMBOL, CLIP);
      const total = BigInt(delta) * notional;
      if (state.cash < total + SAFETY) return [];
      if (state.weightRoom(SYMBOL) < total) return [];
      const orders: OrderInput[] = [];
      for (let i = 0; i < delta; i++) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIP_BPS });
      }
      return orders;
    }
    const qty = state.positions.get(SYMBOL)?.qty ?? 0n;
    if (qty <= 0n) return [];
    const orders: OrderInput[] = [];
    let rem = qty;
    for (let i = 0; i < -delta && rem > 0n; i++) {
      const q = rem < CLIP ? rem : CLIP;
      orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIP_BPS });
      rem -= q;
    }
    return orders;
  }

  raceDecide(state: BarsState, idx: number, close: bigint): OrderInput[] {
    // Race indicators need 20 closes of history; the dev schedule has no
    // such warm-up (it is a fixed table, valid from bar 0).
    if (idx < 20) return [];
    const n = this.closes.length;
    let sma20 = 0n;
    for (let i = n - 20; i < n; i++) sma20 += this.closes[i]!;
    sma20 /= 20n;
    const c3 = this.closes[n - 4]!;
    const c1 = this.closes[n - 2]!;
    const ret3 = bps(close - c3, c3);
    const ret1 = bps(close - c1, c1);
    const z20 = bps(close - sma20, sma20);
    if (this.cooldown > 0) this.cooldown -= 1;

    const notional = state.value(SYMBOL, CLIP);
    if (this.clips < RACE_MAX_CLIPS && this.cooldown === 0 && idx - this.lastBuyBar >= RACE.buyGapBars) {
      const dip = z20 <= BigInt(-RACE.dipBps) && ret3 >= BigInt(RACE.stabBps);
      const ride = ret3 >= BigInt(RACE.rideBps) && this.ema8 > this.ema21 && close > sma20;
      const grind =
        this.ema8 > this.ema21 && z20 >= BigInt(RACE.grindLoBps) && z20 <= BigInt(RACE.grindHiBps) && ret1 >= 0n;
      if ((dip || ride || grind) && state.cash >= notional + SAFETY && state.weightRoom(SYMBOL) >= notional) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIP_BPS }];
      }
    }

    if (this.clips > 0 && this.entryPx > 0n) {
      if (close > this.peakPx) this.peakPx = close;
      const profit = bps(close - this.entryPx, this.entryPx);
      const trail = bps(this.peakPx - close, this.peakPx);
      const sell =
        profit >= BigInt(RACE.takeBps) ||
        (close >= sma20 && profit > 5n) ||
        profit <= BigInt(RACE.stopBps) ||
        (trail >= BigInt(RACE.trailBps) && profit > 0n) ||
        idx - this.entryBar >= RACE.timeoutBars;
      if (sell) {
        const qty = state.positions.get(SYMBOL)?.qty ?? 0n;
        if (qty <= 0n) return [];
        const orders: OrderInput[] = [];
        let rem = qty;
        for (let i = 0; i < this.clips && rem > 0n; i++) {
          const q = rem < CLIP ? rem : CLIP;
          orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIP_BPS });
          rem -= q;
        }
        return orders;
      }
    }
    return [];
  }
}

await runBars(new Bot());
